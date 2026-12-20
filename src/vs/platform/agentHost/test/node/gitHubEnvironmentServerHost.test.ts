/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../base/common/async.js';
import { decodeBase64, VSBuffer } from '../../../../base/common/buffer.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import type { DisposableStore } from '../../../../base/common/lifecycle.js';
import { observableValue, type IObservable } from '../../../../base/common/observable.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { runWithFakedTimers } from '../../../../base/test/common/timeTravelScheduler.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import type { IGitHubEnvironmentServer, IGitHubEnvironmentServerStream } from '../../common/agentService.js';
import { AgentHostClientConnectionKind } from '../../common/agentHostTelemetry.js';
import { gitHubEnvironmentFrameBytes, gitHubEnvironmentMaxStreams, gitHubEnvironmentWindowBytes, type GitHubEnvironmentServerFrame } from '../../common/gitHubEnvironmentServerProtocol.js';
import { GitHubEnvironmentStreamPool } from '../../common/gitHubEnvironmentServerStream.js';
import type { IProtocolTransport } from '../../common/state/sessionTransport.js';
import { GitHubEnvironmentServerHost, isAuthenticatedMissionControlLane, type IGitHubEnvironmentServerGrant } from '../../node/gitHubEnvironmentServerHost.js';

const owner = 'owner';

class TestEndpoint implements IGitHubEnvironmentServerStream {
	readonly written: string[] = [];
	ended = false;
	disposed = false;
	private readonly _chunks: VSBuffer[] = [];
	private _eof = false;
	private _reader: DeferredPromise<void> | undefined;

	/** Queues server output; `undefined` ends it. */
	push(data: VSBuffer | undefined): void {
		if (data) {
			this._chunks.push(data);
		} else {
			this._eof = true;
		}
		this._reader?.complete();
	}

	async read(): Promise<VSBuffer | undefined> {
		while (!this._chunks.length && !this._eof && !this.disposed) {
			this._reader = new DeferredPromise<void>();
			await this._reader.p;
		}
		return this._chunks.shift();
	}

	async write(data: VSBuffer): Promise<void> {
		this.written.push(data.toString());
	}

	async drain(): Promise<void> { }

	async end(): Promise<void> {
		this.ended = true;
	}

	dispose(): void {
		this.disposed = true;
		this._reader?.complete();
	}
}

class TestServer implements IGitHubEnvironmentServer {
	readonly connectionToken = 'server-token';
	readonly endpoints: TestEndpoint[] = [];
	readonly tokens: CancellationToken[] = [];
	/** Holds back the next opens until completed. */
	gate: DeferredPromise<void> | undefined;

	async openStream(token: CancellationToken): Promise<IGitHubEnvironmentServerStream> {
		this.tokens.push(token);
		await this.gate?.p;
		const endpoint = new TestEndpoint();
		this.endpoints.push(endpoint);
		return endpoint;
	}
}

function createHost(store: Pick<DisposableStore, 'add'>, grant: IObservable<IGitHubEnvironmentServerGrant | undefined>, send: (frame: GitHubEnvironmentServerFrame) => void, authorized = () => true) {
	const onDidChangeAuthorization = store.add(new Emitter<void>());
	const host = store.add(new GitHubEnvironmentServerHost(grant, {
		send,
		captureAuthorization: () => {
			const check = () => {
				if (!authorized()) {
					throw new Error('Unauthorized');
				}
			};
			check();
			return check;
		},
		onDidChangeAuthorization: onDidChangeAuthorization.event,
	}));
	return { host, onDidChangeAuthorization };
}

function describeFrame(frame: GitHubEnvironmentServerFrame): string {
	switch (frame.kind) {
		case 'bind':
		case 'bound':
		case 'revoke':
			return `${frame.kind} ${frame.binding}`;
		default:
			return `${frame.kind} ${frame.binding} ${frame.stream}`;
	}
}

suite('GitHubEnvironmentServerHost', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function connect() {
		const server = new TestServer();
		const expiresAt = Date.now() + 60_000;
		const grant = observableValue<IGitHubEnvironmentServerGrant | undefined>('grant', { owner, expiresAt, server });
		const sent: GitHubEnvironmentServerFrame[] = [];
		const binding = 'binding';
		const streams: IGitHubEnvironmentServerStream[] = [];
		const { host } = createHost(store, grant, frame => {
			sent.push(frame);
			if (frame.kind === 'ready') {
				streams[frame.stream] = client.open(frame.stream);
			} else if (frame.kind === 'data' || frame.kind === 'credit' || frame.kind === 'end' || frame.kind === 'reset') {
				client.receive(frame);
			}
		});
		const client = store.add(new GitHubEnvironmentStreamPool(frame => host.receive({ ...frame, binding })));
		host.receive({ kind: 'bind', binding });
		let next = 0;
		const open = async () => {
			const stream = ++next;
			host.receive({ kind: 'open', stream, binding });
			await timeout(0);
			assert.ok(streams[stream], 'Host refused the connection');
			return streams[stream];
		};
		return { host, server, sent, binding, expiresAt, open };
	}

	test('serves only the owner\'s authenticated, writable Mission Control lane', () => {
		const isLane = (overrides: Partial<IProtocolTransport>) => isAuthenticatedMissionControlLane(upcastPartial<IProtocolTransport>({
			clientConnectionKind: AgentHostClientConnectionKind.MissionControl,
			relayClientId: 'client',
			relayPassive: false,
			relayAuthentication: { authenticated: true, resource: 'https://api.github.com', owner },
			...overrides,
		}), 'client', owner);
		assert.deepStrictEqual([
			isLane({}),
			isLane({ clientConnectionKind: AgentHostClientConnectionKind.WebPubSub }),
			isLane({ relayClientId: 'other' }),
			isLane({ relayPassive: true }),
			isLane({ relayAuthentication: { authenticated: false, resource: 'https://api.github.com', owner } }),
			isLane({ relayAuthentication: { authenticated: true, resource: 'https://api.github.com', owner: 'other' } }),
		], [true, false, false, false, false, false]);
	});

	test('bridges a stream both ways and keeps a window of server output in flight', async () => {
		const { server, open, sent, binding, expiresAt } = connect();
		const clientStream = await open();
		const endpoint = server.endpoints[0];
		await clientStream.write(VSBuffer.fromString('hello'));
		const delivered = () => sent.reduce((sum, frame) => frame.kind === 'data' ? sum + decodeBase64(frame.data).byteLength : sum, 0);
		const chunk = gitHubEnvironmentFrameBytes;
		const count = gitHubEnvironmentWindowBytes / chunk + 1;
		for (let i = 0; i < count; i++) {
			endpoint.push(VSBuffer.alloc(chunk));
		}
		await timeout(0);
		const beforeCredit = delivered();
		await clientStream.read();
		// Consumes the first chunk, which lets exactly one more into the window.
		await clientStream.read();
		await timeout(0);
		const afterCredit = delivered();

		endpoint.push(undefined);
		let received = 2;
		while (await clientStream.read()) {
			received++;
		}
		await clientStream.end();
		await timeout(0);

		assert.deepStrictEqual({ handshake: sent.slice(0, 2), written: endpoint.written, beforeCredit, afterCredit, received, ended: endpoint.ended, disposed: endpoint.disposed }, {
			handshake: [{ binding, kind: 'bound', connectionToken: server.connectionToken, expiresAt }, { binding, kind: 'ready', stream: 1 }],
			written: ['hello'],
			beforeCredit: gitHubEnvironmentWindowBytes,
			afterCredit: gitHubEnvironmentWindowBytes + chunk,
			received: count,
			ended: true,
			disposed: true,
		});
	});

	test('abandoning a half-closed stream after server EOF releases the socket and its slot', async () => {
		const { server, open } = connect();
		for (let i = 0; i <= gitHubEnvironmentMaxStreams; i++) {
			const stream = await open();
			const endpoint = server.endpoints[i];
			endpoint.push(undefined);
			await stream.read();
			stream.dispose();
		}
		assert.ok(server.endpoints.every(endpoint => endpoint.disposed));
	});

	test('a protocol error cancels a stalled socket drain without interrupting a sibling stream', async () => {
		const { host, server, binding, open } = connect();
		const [blocked, sibling] = await Promise.all([open(), open()]);
		const started = new DeferredPromise<void>();
		const stalled = new DeferredPromise<void>();
		server.endpoints[0].drain = () => {
			started.complete();
			return stalled.p;
		};
		await blocked.write(VSBuffer.fromString('a'));
		await started.p;
		const drain = assert.rejects(blocked.drain());
		host.receive({ binding, kind: 'data', stream: 1, offset: 0, data: 'YQ==' });
		await drain;
		await sibling.write(VSBuffer.fromString('b'));
		await sibling.drain();
		assert.deepStrictEqual(server.endpoints.map(e => [e.disposed, e.written]), [[true, ['a']], [false, ['b']]]);
		stalled.complete();
	});

	test('binds only an authorized lane with a usable grant and revokes on expiry, replacement and lapsed authorization', () => runWithFakedTimers({ useFakeTimers: true }, async () => {
		const server = new TestServer();
		const grant = observableValue<IGitHubEnvironmentServerGrant | undefined>('grant', undefined);
		const sent: string[] = [];
		let authorized = false;
		const { host, onDidChangeAuthorization } = createHost(store, grant, frame => sent.push(describeFrame(frame)), () => authorized);

		host.receive({ binding: 'a', kind: 'bind' });
		grant.set({ owner, expiresAt: Date.now() + 1000, server }, undefined);
		host.receive({ binding: 'b', kind: 'bind' });
		authorized = true;
		host.receive({ binding: 'c', kind: 'bind' });
		await timeout(1000);
		host.receive({ binding: 'd', kind: 'bind' });
		grant.set({ owner, expiresAt: Date.now() + 1000, server }, undefined);
		host.receive({ binding: 'e', kind: 'bind' });
		grant.set({ owner, expiresAt: Date.now() + 1000, server }, undefined);
		host.receive({ binding: 'f', kind: 'bind' });
		authorized = false;
		onDidChangeAuthorization.fire();

		assert.deepStrictEqual(sent, ['revoke a', 'revoke b', 'bound c', 'revoke c', 'revoke d', 'bound e', 'revoke e', 'bound f', 'revoke f']);
	}));

	test('resets and revocations release late and live sockets independently across bindings', async () => {
		const server = new TestServer();
		const grant = observableValue<IGitHubEnvironmentServerGrant | undefined>('grant', { owner, expiresAt: Date.now() + 60_000, server });
		const sent: string[] = [];
		const { host } = createHost(store, grant, frame => sent.push(describeFrame(frame)));

		host.receive({ binding: 'a', kind: 'bind' });
		server.gate = new DeferredPromise<void>();
		host.receive({ binding: 'a', kind: 'open', stream: 1 });
		host.receive({ binding: 'a', kind: 'reset', stream: 1 });
		server.gate.complete();
		server.gate = undefined;
		await timeout(0);
		host.receive({ binding: 'a', kind: 'open', stream: 2 });
		host.receive({ binding: 'b', kind: 'bind' });
		host.receive({ binding: 'b', kind: 'open', stream: 2 });
		await timeout(0);
		server.gate = new DeferredPromise<void>();
		// Data before `ready`, then a repeated stream ID.
		host.receive({ binding: 'a', kind: 'open', stream: 3 });
		host.receive({ binding: 'a', kind: 'data', stream: 3, offset: 0, data: 'aGk=' });
		host.receive({ binding: 'a', kind: 'open', stream: 3 });
		server.gate.complete();
		server.gate = undefined;
		await timeout(0);
		const beforeRevoke = server.endpoints.map(endpoint => endpoint.disposed);
		host.receive({ binding: 'b', kind: 'revoke' });
		await timeout(0);

		assert.deepStrictEqual({
			sent,
			beforeRevoke,
			cancelled: server.tokens.map(token => token.isCancellationRequested),
			disposed: server.endpoints.map(endpoint => endpoint.disposed),
		}, {
			sent: ['bound a', 'bound b', 'ready a 2', 'ready b 2', 'reset a 3', 'revoke a'],
			beforeRevoke: [true, true, false, true],
			cancelled: [true, true, true, true],
			disposed: [true, true, true, true],
		});
	});
});
