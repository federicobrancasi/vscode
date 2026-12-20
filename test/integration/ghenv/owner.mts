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
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AgentHostIpcChannels, type IAgentHostManagementService, type IAgentService, type IConnectionTrackerService, type IGitHubEnvironmentServer } from '../../../src/vs/platform/agentHost/common/agentService.js';
import type { ISessionDataService } from '../../../src/vs/platform/agentHost/common/sessionDataService.js';
import type { IProtocolTransport } from '../../../src/vs/platform/agentHost/common/state/sessionTransport.js';
import type { IAgentHostAuthenticationController } from '../../../src/vs/platform/agentHost/node/agentHostAuthenticationService.js';
import type { IAgentHostMacAccessibilityTrustService } from '../../../src/vs/platform/agentHost/node/agentHostMacAccessibilityTrustService.js';
import { AgentHostManagementService } from '../../../src/vs/platform/agentHost/node/agentHostManagementService.js';
import type { IAgentHostSystemWakeService } from '../../../src/vs/platform/agentHost/node/agentHostSystemWakeService.js';
import { MissionControlEditorAccess, type IMissionControlEditorProvider, type IMissionControlEditorRegistration } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlEditorAccess.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { NullTelemetryService } from '../../../src/vs/platform/telemetry/common/telemetryUtils.js';
import type { createTestRelay } from './service.mjs';

/** Only the first physical lane of this isolated service can request the test owner's approval. */
export function testOwner(store: DisposableStore, relay: Awaited<ReturnType<typeof createTestRelay>>, supervisor: IMissionControlEditorProvider['supervisor']) {
	let trusted: IProtocolTransport | undefined;
	store.add(relay.server.onConnection(lane => trusted ??= lane));
	const log = new NullLogService();
	const registration = observableValue<IMissionControlEditorRegistration | undefined>('registration', { owner: '123', environmentId: 'env_fixture' });
	const access = store.add(new MissionControlEditorAccess(registration, {
		verifiedClient: (lane, current) => lane === trusted && current.environmentId === 'env_fixture' && current.owner === '123' ? { label: 'Test editor' } : undefined,
		supervisor
	}, log));
	const management = new AgentHostManagementService(
		upcastPartial<IAgentService>({}), upcastPartial<IConnectionTrackerService>({}), async () => { },
		upcastPartial<ISessionDataService>({}), log, upcastPartial<IAgentHostSystemWakeService>({}),
		upcastPartial<IAgentHostMacAccessibilityTrustService>({}), NullTelemetryService, upcastPartial<IAgentHostAuthenticationController>({})
	);
	management.setMissionControlEditorAccess(access);
	const toClient = store.add(new Emitter<VSBuffer>());
	const toHost = store.add(new Emitter<VSBuffer>());
	const client = store.add(new ChannelClient({ onMessage: toClient.event, send: data => toHost.fire(data) }));
	const server = store.add(new ChannelServer({ onMessage: toHost.event, send: data => toClient.fire(data) }, undefined));
	server.registerChannel(AgentHostIpcChannels.Management, ProxyChannel.fromService(management, store));
	const owner = ProxyChannel.toService<IAgentHostManagementService>(client.getChannel(AgentHostIpcChannels.Management));
	return { access, owner, registration };
}

export function testEndpoint(server: IGitHubEnvironmentServer): IMissionControlEditorProvider['supervisor'] {
	return { async start() { return { server, onDidExit: Event.None, pid: process.pid, async stop() { }, dispose() { } }; } };
}

export async function armTestOwner(store: DisposableStore, owner: IAgentHostManagementService) {
	assert.equal((await owner.getMissionControlEditorAccessStatus()).state, 'off');
	store.add(owner.onDidChangeMissionControlEditorAccess(async status => {
		if (status.state === 'pending' && await owner.claimMissionControlEditorAccess(status.requestId)) {
			await owner.respondMissionControlEditorAccess(status.requestId, true);
		}
	}));
	await owner.startMissionControlEditorAccess();
}
