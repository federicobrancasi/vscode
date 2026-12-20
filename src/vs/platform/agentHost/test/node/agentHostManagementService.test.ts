/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../base/common/async.js';
import { Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import { NullTelemetryService } from '../../../telemetry/common/telemetryUtils.js';
import type { IAgentService, IConnectionTrackerService } from '../../common/agentService.js';
import type { IMissionControlEditorAccess } from '../../common/missionControlEditorAccess.js';
import type { ISessionDataService } from '../../common/sessionDataService.js';
import type { IAgentHostAuthenticationController } from '../../node/agentHostAuthenticationService.js';
import type { IAgentHostMacAccessibilityTrustService } from '../../node/agentHostMacAccessibilityTrustService.js';
import { AgentHostManagementService } from '../../node/agentHostManagementService.js';
import type { IAgentHostSystemWakeService } from '../../node/agentHostSystemWakeService.js';

suite('AgentHostManagementService - Mission Control editor access', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createService(access?: IMissionControlEditorAccess) {
		const service = new AgentHostManagementService(
			new class extends mock<IAgentService>() { override async shutdown() { } }(),
			new class extends mock<IConnectionTrackerService>() { }(),
			async () => { },
			new class extends mock<ISessionDataService>() { override async whenIdle() { } }(),
			new NullLogService(),
			new class extends mock<IAgentHostSystemWakeService>() { }(),
			new class extends mock<IAgentHostMacAccessibilityTrustService>() { }(),
			NullTelemetryService,
			new class extends mock<IAgentHostAuthenticationController>() { }(),
		);
		service.setMissionControlEditorAccess(access);
		return service;
	}

	test('fails closed without a local controller and cannot bind one through IPC', async () => {
		const service = createService();
		const channel = ProxyChannel.fromService(service, store.add(new DisposableStore()));
		assert.throws(() => channel.call(undefined, 'setMissionControlEditorAccess', [{}]));
		await assert.rejects(service.startMissionControlEditorAccess(), /unavailable/);
		await assert.rejects(service.respondMissionControlEditorAccess('request', true));
		await service.stopMissionControlEditorAccess();
		assert.deepStrictEqual([await service.getMissionControlEditorAccessStatus(), await service.claimMissionControlEditorAccess('request')], [{ state: 'unavailable' }, false]);
	});

	test('rejects malformed IPC decisions and withdraws immediately while approval is in flight', async () => {
		const approval = new DeferredPromise<void>();
		const calls: string[] = [];
		const service = createService({
			onDidChange: Event.None,
			getStatus: async () => ({ state: 'off' }),
			start: async () => { calls.push('start'); },
			claim: async id => { calls.push(`claim ${id}`); return true; },
			respond: async (id, approved) => { calls.push(`respond ${id} ${approved}`); await approval.p; },
			stop: async () => { calls.push('stop'); },
		});
		const channel = ProxyChannel.fromService(service, store.add(new DisposableStore()));
		assert.throws(() => channel.call(undefined, 'setMissionControlEditorAccess', [undefined]));
		assert.strictEqual(await channel.call(undefined, 'claimMissionControlEditorAccess', [42]), false);
		await assert.rejects(channel.call(undefined, 'respondMissionControlEditorAccess', ['request', 'false']));
		await assert.rejects(service.respondMissionControlEditorAccess('', true));
		await service.startMissionControlEditorAccess();
		await service.claimMissionControlEditorAccess('request');
		const responding = service.respondMissionControlEditorAccess('request', true);
		await service.stopMissionControlEditorAccess();
		const shutdown = service.shutdown();
		await assert.rejects(service.startMissionControlEditorAccess(), /shutting down/);
		await assert.rejects(service.respondMissionControlEditorAccess('request', true), /shutting down/);
		assert.deepStrictEqual({ calls, status: await service.getMissionControlEditorAccessStatus() }, {
			calls: ['start', 'claim request', 'respond request true', 'stop', 'stop'],
			status: { state: 'unavailable' },
		});
		await approval.complete();
		await Promise.all([responding, shutdown]);
	});
});
