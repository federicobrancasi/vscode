/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { observableValue } from '../../../src/vs/base/common/observable.js';
import { WebPubSubRelayTransport } from '../../../src/vs/platform/agentHost/browser/webPubSubRelayTransport.js';
import { readAgentHostAuthenticationEncryption } from '../../../src/vs/platform/agentHost/common/meta/agentHostAuthenticationEncryption.js';
import type { ProtocolMessage } from '../../../src/vs/platform/agentHost/common/state/sessionProtocol.js';
import type { IGitHubEnvironmentServerGrant } from '../../../src/vs/platform/agentHost/node/gitHubEnvironmentServerHost.js';
import { sealMissionControlCredential } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlAuthentication.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { createProtocolClient, installProtocolServer } from './protocol.mjs';
import { createTestRelay } from './service.mjs';

const ping = { jsonrpc: '2.0', id: 1, method: 'ping', params: { channel: 'ahp-root://' } } as const;

test('admits the real lane on connect, delivers ping and negotiates batched replies', { timeout: 5000 }, async t => {
	const store = new DisposableStore();
	t.after(() => store.dispose());
	const relay = await createTestRelay(store);
	const connection = Event.toPromise(relay.server.onConnection, store);
	const client = store.add(new WebPubSubRelayTransport(relay.options, new NullLogService()));
	await client.connect();
	const lane = await connection;
	assert.deepEqual({ client: lane.relayClientId, identity: lane.relayAuthentication, frames: relay.stats() }, {
		client: relay.options.clientId, identity: { authenticated: false, resource: relay.authentication.resource, owner: '123' },
		frames: { toHost: 1, toClient: 0 },
	});

	const received: ProtocolMessage[] = [];
	store.add(client.onMessage(message => received.push(message)));
	const requests = [1, 2, 3].map(id => ({ ...ping, id }));
	for (const request of requests) {
		const inbound = Event.toPromise(lane.onMessage, store);
		client.send(request);
		assert.deepEqual(await inbound, request);
	}
	const replies = requests.map(({ id }) => ({ jsonrpc: '2.0', id, result: null } as const));
	const last = Event.toPromise(Event.filter(client.onMessage, message => 'id' in message && message.id === 3), store);
	for (const reply of replies) {
		lane.send(reply);
	}
	await last;
	// The first reply waits for its publish ack while the next two queue and share one WPS frame.
	assert.deepEqual({ received, frames: relay.stats() }, { received: replies, frames: { toHost: 4, toClient: 2 } });
});

test('validates only the sealed fixture identity and interrupts both sockets exactly once', { timeout: 5000 }, async t => {
	const store = new DisposableStore();
	t.after(() => store.dispose());
	const relay = await createTestRelay(store);
	const connection = Event.toPromise(relay.server.onConnection, store);
	const client = store.add(new WebPubSubRelayTransport(relay.options, new NullLogService()));
	await client.connect();
	const lane = await connection;
	assert.ok(lane.relayAuthenticate && lane.relayCaptureAuthorization);
	const encryption = readAgentHostAuthenticationEncryption({ _meta: relay.server.rootMeta }, undefined, 'auth-token');
	assert.ok(encryption);
	const { resource } = relay.authentication;
	const token = await sealMissionControlCredential({ ...encryption, resource, token: 'other-fixture' });
	await assert.rejects(lane.relayAuthenticate({ resource, token }), /401/);
	assert.throws(() => lane.relayCaptureAuthorization?.(), /authentication is required/);
	await lane.relayAuthenticate(relay.authentication);
	const check = lane.relayCaptureAuthorization();
	check();

	const closes = { host: 0, client: 0 };
	store.add(lane.onClose(() => closes.host++));
	store.add(client.onClose(() => closes.client++));
	const before = relay.stats();
	client.send(ping);
	lane.send({ jsonrpc: '2.0', id: ping.id, result: null });
	relay.disconnect();
	relay.disconnect();
	await Promise.resolve();
	assert.deepEqual({ closes, frames: relay.stats(), open: client.isOpen, host: relay.server.closeInfo?.reason }, {
		closes: { host: 1, client: 1 }, frames: before, open: false, host: 'socketClose',
	});
	assert.throws(check, /authentication is required/);
	assert.throws(() => client.send(ping), /closed/);
});

async function serverTrial(store: DisposableStore, enabled = true) {
	const relay = await createTestRelay(store);
	const writes: VSBuffer[] = [];
	const closed: DeferredPromise<void>[] = [];
	const grant = observableValue<IGitHubEnvironmentServerGrant | undefined>('grant', {
		owner: '123', expiresAt: Date.now() + 60_000,
		server: {
			connectionToken: randomUUID(),
			async openStream() {
				const done = new DeferredPromise<void>();
				closed.push(done);
				let first = true;
				return {
					async read() {
						if (first) {
							first = false;
							return VSBuffer.fromString('server hello');
						}
						await done.p;
						return undefined;
					},
					async write(data) { writes.push(data); },
					async drain() { },
					async end() { done.complete(); },
					dispose() { done.complete(); }
				};
			}
		}
	});
	installProtocolServer(store, relay.server, { scopedRelayCredentials: true, gitHubEnvironmentServer: enabled ? grant : undefined });
	const client = createProtocolClient(store, new WebPubSubRelayTransport(relay.options, new NullLogService()), relay.options.clientId);
	await client.connect();
	await relay.authenticate(client);
	return { relay, client, grant, writes, closed };
}

test('chat admission without a server grant never opens an editor stream', async t => {
	const store = new DisposableStore();
	t.after(() => store.dispose());
	const { client, closed } = await serverTrial(store, false);
	assert.equal(await client.acquireGitHubEnvironmentServer(CancellationToken.None), undefined);
	await client.ping();
	assert.equal(closed.length, 0);
});

test('owner withdrawal aborts both dials without interrupting the chat lane', async t => {
	const store = new DisposableStore();
	t.after(() => store.dispose());
	const { client, grant, closed, writes } = await serverTrial(store);
	const capability = await client.acquireGitHubEnvironmentServer(CancellationToken.None);
	const server = capability?.get();
	assert.ok(server);
	const streams = await Promise.all([server.openStream(CancellationToken.None), server.openStream(CancellationToken.None)]);
	assert.deepEqual(await Promise.all(streams.map(async stream => (await stream.read())?.toString())), ['server hello', 'server hello']);
	const pending = streams.map(stream => assert.rejects(stream.read()));
	const bytes = VSBuffer.wrap(Uint8Array.from({ length: 5 * 1024 * 1024 + 11 }, (_, i) => i % 251));
	await streams[0].write(bytes);
	await streams[0].drain();
	assert.ok(Buffer.from(VSBuffer.concat(writes).buffer).equals(Buffer.from(bytes.buffer)));
	grant.set(undefined, undefined);
	await Promise.all([...pending, ...closed.map(c => c.p)]);
	assert.equal(capability?.get(), undefined);
	await assert.rejects(server.openStream(CancellationToken.None));
	await client.ping();
});

test('cancelling a resolution releases its stream; breaking the outer socket interrupts its replacement', async t => {
	const store = new DisposableStore();
	t.after(() => store.dispose());
	const { relay, client, closed } = await serverTrial(store);
	const lifetime = store.add(new CancellationTokenSource());
	const first = await client.acquireGitHubEnvironmentServer(lifetime.token);
	assert.ok(first);
	const original = first.get();
	assert.ok(original);
	await original.openStream(lifetime.token);
	lifetime.cancel();
	await closed[0].p;
	assert.equal(first.get(), undefined);
	const second = await client.acquireGitHubEnvironmentServer(CancellationToken.None);
	const server = second?.get();
	assert.ok(server);
	const streams = await Promise.all([server.openStream(CancellationToken.None), server.openStream(CancellationToken.None)]);
	await Promise.all(streams.map(stream => stream.read()));
	const reads = streams.map(stream => assert.rejects(stream.read()));
	relay.disconnect();
	await Promise.all([...reads, ...closed.map(c => c.p)]);
	assert.equal(second?.get(), undefined);
	assert.equal(closed.length, 3);
});
