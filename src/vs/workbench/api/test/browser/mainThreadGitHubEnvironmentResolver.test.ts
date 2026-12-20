/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../base/common/async.js';
import { encodeHex, VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { constObservable, observableValue } from '../../../../base/common/observable.js';
import { isWeb } from '../../../../base/common/platform.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { AgentHostClientConnectionKind } from '../../../../platform/agentHost/common/agentHostTelemetry.js';
import { IAgentConnection, IGitHubEnvironmentServer, IGitHubEnvironmentServerStream } from '../../../../platform/agentHost/common/agentService.js';
import { cloudSandboxAddress } from '../../../../platform/agentHost/common/cloudSandboxAgentHost.js';
import { IMissionControlEnvironmentService } from '../../../../platform/agentHost/common/missionControlEnvironment.js';
import { IRemoteAgentHostService, RemoteAgentHostEntryType } from '../../../../platform/agentHost/common/remoteAgentHostService.js';
import { ManagedRemoteConnection } from '../../../../platform/remote/common/remoteAuthorityResolver.js';
import { RemoteSocketFactoryService } from '../../../../platform/remote/common/remoteSocketFactoryService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IExtHostContext } from '../../../services/extensions/common/extHostCustomers.js';
import { ExtensionHostKind } from '../../../services/extensions/common/extensionHostKind.js';
import { RPCProtocol } from '../../../services/extensions/common/rpcProtocol.js';
import { MainThreadGitHubEnvironmentResolver } from '../../browser/mainThreadGitHubEnvironmentResolver.js';
import { MainThreadManagedSockets } from '../../browser/mainThreadManagedSockets.js';
import { ExtHostContext, MainContext } from '../../common/extHost.protocol.js';
import { resolveGitHubEnvironment } from '../../common/extHostGitHubEnvironmentResolver.js';
import { ExtHostManagedSockets } from '../../common/extHostManagedSockets.js';
import { ExtHostRpcService } from '../../common/extHostRpcService.js';
import { TestRPCProtocol } from '../common/testRPCProtocol.js';

suite('GitHub Environment managed authority', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const id = 'env_Case+with@delimiters';
	const authority = `ghenv+${encodeHex(VSBuffer.fromString(id))}`;

	class TestStream implements IGitHubEnvironmentServerStream {
		input = new DeferredPromise<VSBuffer | undefined>();
		readonly closed = new DeferredPromise<void>();
		readonly writes: string[] = [];
		readonly flushed = new DeferredPromise<void>();
		async read() {
			const data = await this.input.p;
			this.input = new DeferredPromise<VSBuffer | undefined>();
			return data;
		}
		async write(data: VSBuffer) {
			this.writes.push(data.toString());
			if (data.toString().startsWith('GET ')) {
				await this.input.complete(VSBuffer.fromString('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
			}
		}
		drain() { return this.flushed.p; }
		async end() { }
		dispose() {
			this.input.complete(undefined);
			this.flushed.complete();
			this.closed.complete();
		}
	}

	function fixture({ target = authority, web = isWeb, kind, isExtensionDevelopment = true }: {
		target?: string;
		web?: boolean;
		kind?: ExtensionHostKind;
		isExtensionDevelopment?: boolean;
	} = {}) {
		const streams: TestStream[] = [];
		const server: IGitHubEnvironmentServer = {
			connectionToken: generateUuid(),
			openStream: async () => {
				const stream = new TestStream();
				streams.push(stream);
				return stream;
			}
		};
		const capability = observableValue<IGitHubEnvironmentServer | undefined>('server', server);
		const client = upcastPartial<IAgentConnection>({ clientConnectionKind: AgentHostClientConnectionKind.MissionControl, acquireGitHubEnvironmentServer: async () => capability });
		const context = new TestRPCProtocol();
		context.extensionHostKind = kind ?? (web ? ExtensionHostKind.LocalWebWorker : ExtensionHostKind.LocalProcess);
		const discovered = observableValue<ReadonlySet<string>>('online', new Set());
		const inventory = upcastPartial<IMissionControlEnvironmentService>({
			enabled: true,
			accountKey: 'owner',
			ownEnvironmentId: constObservable(undefined),
			hosts: constObservable([{ name: 'test', id, kind: 'user-local', status: 'online' }]),
			discoveredOnlineHostIds: discovered,
			initialize: async () => { },
			refresh: async () => discovered.set(new Set([id]), undefined),
			connect: async environmentId => assert.strictEqual(environmentId, id),
		});
		const hosts = upcastPartial<IRemoteAgentHostService>({
			getEntryByAddress: address => ({ name: 'test', connection: { type: RemoteAgentHostEntryType.CloudSandbox, address, environmentId: id, environmentKind: 'user-local' } }),
			getConnection: address => address === cloudSandboxAddress(id) ? client : undefined,
			onDidChangeConnections: Event.None,
		});
		const Resolver = web === isWeb ? MainThreadGitHubEnvironmentResolver : class extends MainThreadGitHubEnvironmentResolver {
			protected override readonly _isWeb = web;
		};
		const bridge = store.add(new Resolver(context, upcastPartial<IWorkbenchEnvironmentService>({ isExtensionDevelopment, remoteAuthority: target }), inventory, hosts));
		return { streams, server, capability, bridge, client, discovered, resolve: (requested = target) => resolveGitHubEnvironment(bridge, requested, CancellationToken.None) };
	}

	test('managed sockets upgrade independently and report server EOF as a close over extension RPC', async () => {
		const { bridge, streams, server } = fixture();
		const toMain = store.add(new Emitter<VSBuffer>());
		const toExt = store.add(new Emitter<VSBuffer>());
		const main = store.add(new RPCProtocol({ onMessage: toMain.event, send: data => queueMicrotask(() => toExt.fire(data)) }));
		const ext = store.add(new RPCProtocol({ onMessage: toExt.event, send: data => queueMicrotask(() => toMain.fire(data)) }));
		const sockets = new RemoteSocketFactoryService();
		const context = upcastPartial<IExtHostContext>({ getProxy: identifier => main.getProxy(identifier) });
		main.set(MainContext.MainThreadGitHubEnvironmentResolver, bridge);
		main.set(MainContext.MainThreadManagedSockets, store.add(new MainThreadManagedSockets(context, sockets)));
		const factories = ext.set(ExtHostContext.ExtHostManagedSockets, store.add(new ExtHostManagedSockets(new ExtHostRpcService(ext))));
		const result = await resolveGitHubEnvironment(ext.getProxy(MainContext.MainThreadGitHubEnvironmentResolver), authority, CancellationToken.None);
		assert.ok(result.connectionToken === server.connectionToken);
		factories.setFactory(1, result.makeConnection);
		await ext.drain();
		const [management, extensionHost] = await Promise.all(['management', 'extensionHost'].map(async label => {
			return store.add(await sockets.connect(new ManagedRemoteConnection(1), '/', `test=${label}`, label));
		}));
		const data = Event.toPromise(extensionHost.onData);
		const bytes = VSBuffer.wrap(new Uint8Array([0, 128, 255]));
		await streams[1].input.complete(bytes);
		assert.deepStrictEqual([...(await data).buffer], [...bytes.buffer]);
		const closed = Event.toPromise(management.onClose);
		await streams[0].input.complete(undefined);
		await closed;
		extensionHost.end();
		await Promise.all(streams.map(s => s.closed.p));
		assert.deepStrictEqual(streams.map(s => s.writes[0].split('\r\n')[0]), [
			'GET ws://localhost/?test=management&skipWebSocketFrames=true HTTP/1.1',
			'GET ws://localhost/?test=extensionHost&skipWebSocketFrames=true HTTP/1.1',
		]);
	});

	test('cold management and extension host dials drain and close independently without workspace startup', async () => {
		const { streams, resolve } = fixture();
		const result = await resolve();
		const [management, extensionHost] = await Promise.all([result.makeConnection(), result.makeConnection()]);
		management.send(VSBuffer.fromString('control').buffer);
		extensionHost.send(VSBuffer.fromString('data').buffer);
		const reply = Event.toPromise<Uint8Array>(listener => extensionHost.onDidReceiveMessage(listener));
		const drain = management.drain?.();
		streams[0].flushed.complete();
		await drain;
		management.end();
		await streams[0].closed.p;
		assert.deepStrictEqual(streams.map(stream => [stream.writes, stream.closed.isSettled]), [[['control'], true], [['data'], false]]);
		streams[1].input.complete(VSBuffer.fromString('reply'));
		assert.strictEqual(VSBuffer.wrap(await reply).toString(), 'reply');
		extensionHost.end();
		await streams[1].closed.p;
	});

	for (const { platform, web, kind, wrongHost } of [
		{ platform: 'web', web: true, kind: ExtensionHostKind.LocalWebWorker, wrongHost: ExtensionHostKind.LocalProcess },
		{ platform: 'desktop', web: false, kind: ExtensionHostKind.LocalProcess, wrongHost: ExtensionHostKind.LocalWebWorker },
	]) {
		test(`${platform} admits only its local development resolver for the current authority`, async () => {
			const { resolve, server } = fixture({ web, kind });
			assert.strictEqual((await resolve()).connectionToken, server.connectionToken);
			await assert.rejects(resolve('ghenv+61'), /local development resolver/);
			await assert.rejects(fixture({ web, kind, isExtensionDevelopment: false }).resolve(), /local development resolver/);
			await assert.rejects(fixture({ web, kind: wrongHost }).resolve(), /local development resolver/);
			await assert.rejects(fixture({ web, kind: ExtensionHostKind.Remote }).resolve(), /local development resolver/);
		});
	}

	test('rejects malformed encodings', async () => {
		for (const value of ['ghenv+', 'ghenv+ff', 'ghenv+6', 'ghenv+4A', 'ghenv+6162@nested']) {
			await assert.rejects(fixture({ target: value }).resolve(), /Invalid GitHub Environment/);
		}
	});

	test('rejects missing server access or invalid authentication before opening any streams', async () => {
		const { streams, resolve, capability, server } = fixture();
		capability.set(undefined, undefined);
		await assert.rejects(resolve(), /does not offer/);
		for (const connectionToken of [undefined, '', 'invalid/token', 'a'.repeat(1025)]) {
			capability.set(upcastPartial<IGitHubEnvironmentServer>({ connectionToken, openStream: server.openStream }), undefined);
			await assert.rejects(resolve(), { message: 'This GitHub Environment did not provide valid VS Code Server authentication.' });
		}
		assert.strictEqual(streams.length, 0);
	});

	test('rotating server authentication invalidates the old factory and binds the next authority to the replacement', async () => {
		const { resolve, capability, server } = fixture();
		const previous = await resolve();
		const replacement = { ...server, connectionToken: generateUuid() };
		capability.set(replacement, undefined);
		await assert.rejects(async () => previous.makeConnection(), isCancellationError);
		const current = await resolve();
		assert.ok(previous.connectionToken === server.connectionToken && current.connectionToken === replacement.connectionToken);
	});

	test('capability withdrawal closes the stream and rejects future dials without switching transports', async () => {
		const { streams, resolve, capability } = fixture();
		const result = await resolve();
		const socket = await result.makeConnection();
		const ended = Event.toPromise<void>(listener => socket.onDidEnd(listener));
		store.add(socket.onDidReceiveMessage(() => assert.fail('unexpected data')));
		capability.set(undefined, undefined);
		await ended;
		await assert.rejects(async () => result.makeConnection(), isCancellationError);
		await assert.rejects(resolve(), /does not offer/);
		assert.deepStrictEqual(streams.map(s => s.closed.isSettled), [true]);
	});

	test('a late dial is discarded when another resolution supersedes it', async () => {
		const { resolve, capability, server } = fixture();
		const pending = new DeferredPromise<IGitHubEnvironmentServerStream>();
		capability.set({ ...server, openStream: () => pending.p }, undefined);
		const first = await resolve();
		const opening = assert.rejects(async () => first.makeConnection(), isCancellationError);
		await resolve();
		await opening;
		const late = new TestStream();
		await pending.complete(late);
		await late.closed.p;
		assert.strictEqual(late.closed.isSettled, true);
	});

	async function pendingGrant() {
		const { client, resolve, capability, streams, discovered } = fixture();
		const pending = new DeferredPromise<typeof capability>();
		const started = new DeferredPromise<CancellationToken>();
		client.acquireGitHubEnvironmentServer = lifetime => {
			started.complete(lifetime);
			return pending.p;
		};
		const cancelled = assert.rejects(resolve(), isCancellationError);
		const lifetime = await started.p;
		client.acquireGitHubEnvironmentServer = async () => capability;
		return { resolve, streams, discovered, cancelled, lifetime, complete: () => pending.complete(capability) };
	}

	test('withdrawing discovery cancels a pending grant without waiting for owner approval', async () => {
		const { discovered, cancelled, lifetime, complete } = await pendingGrant();
		discovered.set(new Set(), undefined);
		const withdrawn = lifetime.isCancellationRequested;
		await complete();
		await cancelled;
		assert.ok(withdrawn);
	});

	test('superseding a pending server grant cancels its lifetime before a replacement can dial', async () => {
		const { resolve, streams, cancelled, lifetime, complete } = await pendingGrant();
		const replacement = await resolve();
		await cancelled;
		await complete();
		const socket = await replacement.makeConnection();
		assert.deepStrictEqual([lifetime.isCancellationRequested, streams.length], [true, 1]);
		socket.end();
	});

	test('a large coalesced protocol write drains before subsequent data', async () => {
		const { streams, resolve } = fixture();
		const socket = await (await resolve()).makeConnection();
		const writes: VSBuffer[] = [];
		streams[0].write = async data => { writes.push(data); };
		const payload = VSBuffer.wrap(new Uint8Array(5 * 1024 * 1024 + 11).fill(251));
		payload.buffer[0] = 1;
		payload.buffer[payload.byteLength - 1] = 2;
		const previous = VSBuffer.fromString('previous');
		const next = VSBuffer.fromString('next');
		socket.send(previous.buffer);
		socket.send(payload.buffer);
		socket.send(next.buffer);
		await streams[0].flushed.complete();
		await socket.drain?.();
		assert.ok(VSBuffer.concat(writes).equals(VSBuffer.concat([previous, payload, next])));
		socket.end();
		await streams[0].closed.p;
	});

	test('a stalled writer cannot grow the queue indefinitely or block the other stream', async () => {
		const { streams, resolve } = fixture();
		const stalled = new DeferredPromise<void>();
		const started = new DeferredPromise<void>();
		const result = await resolve();
		const bulk = await result.makeConnection();
		const control = await result.makeConnection();
		streams[0].write = () => {
			started.complete();
			return stalled.p;
		};
		const failed = Event.toPromise<Error | undefined>(listener => bulk.onDidClose(listener));
		const chunk = new Uint8Array(512 * 1024);
		bulk.send(chunk);
		await started.p;
		for (let i = 0; i < 8; i++) {
			bulk.send(chunk);
		}
		assert.match((await failed)?.message ?? '', /outgoing data/);
		control.send(VSBuffer.fromString('ping').buffer);
		await streams[1].flushed.complete();
		await control.drain?.();
		assert.deepStrictEqual(streams.map(s => [s.closed.isSettled, s.writes]), [[true, []], [false, ['ping']]]);
		await stalled.complete();
		control.end();
		await streams[1].closed.p;
	});
});
