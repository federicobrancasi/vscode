/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import type { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { observableValue } from '../../../src/vs/base/common/observable.js';
import { ChannelClient, ChannelServer, ProxyChannel } from '../../../src/vs/base/parts/ipc/common/ipc.js';
import type { IGitHubEnvironmentServer } from '../../../src/vs/platform/agentHost/common/agentService.js';
import type { IProtocolTransport } from '../../../src/vs/platform/agentHost/common/state/sessionTransport.js';
import { MissionControlEditorAccess, type IMissionControlEditorProvider, type IMissionControlEditorRegistration } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlEditorAccess.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import type { createTestRelay } from './service.mjs';

type TestOwner = Pick<MissionControlEditorAccess, 'getStatus' | 'onDidChange' | 'start' | 'claim' | 'respond' | 'stop'>;

/** Only the first physical lane of this isolated service can request the test owner's approval. */
export function testOwner(store: DisposableStore, relay: Awaited<ReturnType<typeof createTestRelay>>, supervisor: IMissionControlEditorProvider['supervisor']) {
	let trusted: IProtocolTransport | undefined;
	store.add(relay.server.onConnection(lane => trusted ??= lane));
	const registration = observableValue<IMissionControlEditorRegistration | undefined>('registration', { owner: '123', environmentId: 'env_fixture' });
	const access = store.add(new MissionControlEditorAccess(registration, {
		verifiedClient: (lane, current) => lane === trusted && current.environmentId === 'env_fixture' && current.owner === '123' ? { label: 'Test editor' } : undefined,
		supervisor
	}, new NullLogService()));
	const toClient = store.add(new Emitter<VSBuffer>());
	const toHost = store.add(new Emitter<VSBuffer>());
	const client = store.add(new ChannelClient({ onMessage: toClient.event, send: data => toHost.fire(data) }));
	const server = store.add(new ChannelServer({ onMessage: toHost.event, send: data => toClient.fire(data) }, undefined));
	server.registerChannel('owner', ProxyChannel.fromService(access, store));
	const owner = ProxyChannel.toService<TestOwner>(client.getChannel('owner'));
	return { access, owner, registration };
}

export function testEndpoint(server: IGitHubEnvironmentServer): IMissionControlEditorProvider['supervisor'] {
	return { async start() { return { server, onDidExit: Event.None, pid: process.pid, async stop() { }, dispose() { } }; } };
}

export async function armTestOwner(store: DisposableStore, owner: TestOwner) {
	assert.equal((await owner.getStatus()).state, 'off');
	store.add(Event.once(Event.filter(owner.onDidChange, status => status.state === 'pending'))(async status => {
		assert.ok(status.state === 'pending' && await owner.claim(status.requestId));
		await owner.respond(status.requestId, true);
	}));
	await owner.start();
}
