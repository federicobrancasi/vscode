/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../base/common/async.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { observableValue } from '../../../../base/common/observable.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { runWithFakedTimers } from '../../../../base/test/common/timeTravelScheduler.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import type { IGitHubEnvironmentServer } from '../../common/agentService.js';
import type { IProtocolTransport } from '../../common/state/sessionTransport.js';
import { MissionControlEditorAccess, type IMissionControlEditorRegistration } from '../../node/missionControl/missionControlEditorAccess.js';
import type { IMissionControlServerSession } from '../../node/missionControl/missionControlServerSupervisor.js';

suite('Mission Control temporary editor access', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function setupAccess(onStop?: () => void) {
		const registration = observableValue<IMissionControlEditorRegistration | undefined>('registration', { environmentId: 'env', owner: 'owner' });
		const expired = store.add(new Emitter<void>());
		const lane = () => upcastPartial<IProtocolTransport>({
			relayAuthentication: { owner: 'owner', authenticated: true, resource: 'fixture' }, relayClientId: 'same-client-id',
			relayPassive: false, onClose: Event.None, onDidRelayAuthenticationExpire: expired.event
		});
		const first = lane();
		const other = lane();
		const exit = store.add(new Emitter<void>());
		const starts = new DeferredPromise<void>();
		let stopped = 0;
		const session: IMissionControlServerSession = {
			server: upcastPartial<IGitHubEnvironmentServer>({ connectionToken: 'fixture' }),
			pid: 1, onDidExit: exit.event, dispose() { }, async stop() { stopped++; onStop?.(); }
		};
		const control = store.add(new MissionControlEditorAccess(registration, {
			verifiedClient: transport => transport === first || transport === other ? { label: 'Verified client' } : undefined,
			supervisor: { async start() { await starts.p; return session; } },
		}, new NullLogService()));
		async function confirm() {
			const status = await control.getStatus();
			assert.ok(status.state === 'pending' && await control.claim(status.requestId));
			return control.respond(status.requestId, true);
		}
		return { control, confirm, registration, first, other, unverified: lane(), starts, exit, expired, get stopped() { return stopped; } };
	}

	test('no verified transport, registration or owner means no access', async () => {
		const { control, first, unverified, registration } = setupAccess();
		const unavailable = store.add(new MissionControlEditorAccess(registration, undefined, new NullLogService()));
		await assert.rejects(unavailable.start());
		registration.set({ owner: 'other', environmentId: 'env' }, undefined);
		await control.start();
		assert.strictEqual(await control.request(first, 'a', () => { }), false);
		registration.set(undefined, undefined);
		await assert.rejects(control.start());
		assert.deepStrictEqual([unavailable.supports(first), control.supports(unverified), await control.getStatus(), control.grant.get()], [false, false, { state: 'unavailable' }, undefined]);
	});

	test('a second physical lane cannot reuse approval even with the same owner, client id and label', async () => {
		const { control, first, other, unverified, starts, confirm } = setupAccess();
		await control.start();
		assert.strictEqual(await control.request(unverified, 'a', () => { }), false);
		const decision = control.request(first, 'b', () => { });
		const before = await control.request(other, 'c', () => { });
		await starts.complete();
		await confirm();
		const grant = control.grant.get();
		assert.ok(grant);
		assert.deepStrictEqual([before, await decision, control.owns(other, grant), await control.request(other, 'd', () => { }), await control.request(first, 'e', () => { })], [false, true, false, false, true]);
		await control.stop();
	});

	test('a cancelled request cannot be replayed against a new opt-in', async () => {
		const { control, first } = setupAccess();
		await control.start();
		const firstRequest = control.request(first, 'a', () => { });
		const pending = await control.getStatus();
		assert.ok(pending.state === 'pending' && await control.claim(pending.requestId));
		control.cancel(first, 'a');
		await control.start();
		const next = control.request(first, 'b', () => { });
		await assert.rejects(control.respond(pending.requestId, true), isCancellationError);
		assert.deepStrictEqual([await firstRequest, control.grant.get(), (await control.getStatus()).state], [false, undefined, 'pending']);
		await control.stop();
		assert.strictEqual(await next, false);
	});

	test('a failed launch settles the remote request without forwarding the provisioning error', async () => {
		const { control, first, starts, confirm } = setupAccess();
		await control.start();
		const decision = control.request(first, 'a', () => { });
		const denied = assert.rejects(confirm(), { message: 'Could not start the temporary editor server' });
		await starts.error(new Error('private fixture detail'));
		await denied;
		assert.deepStrictEqual([await decision, control.grant.get(), await control.getStatus()], [false, undefined, { state: 'off' }]);
	});

	test('Stop releases a late startup without leaving a window for another launch', async () => {
		const fixture = setupAccess();
		const { control, first, starts } = fixture;
		await control.start();
		const decision = control.request(first, 'binding', () => { });
		const status = await control.getStatus();
		assert.ok(status.state === 'pending' && await control.claim(status.requestId));
		const rejected = assert.rejects(control.respond(status.requestId, true), isCancellationError);
		const stopped = control.stop();
		await assert.rejects(control.start());
		await starts.complete();
		await Promise.all([stopped, rejected]);
		assert.deepStrictEqual([await decision, control.grant.get(), fixture.stopped, await control.getStatus()], [false, undefined, 1, { state: 'off' }]);
	});

	test('a failed stop permits a new trial only after the owned process exits', async () => {
		const { control, first, starts, confirm, exit } = setupAccess(() => { throw new Error('Stop timed out'); });
		await control.start();
		const decision = control.request(first, 'binding', () => { });
		await starts.complete();
		await confirm();
		assert.ok(await decision);
		await assert.rejects(control.stop(), /Stop timed out/);
		await assert.rejects(control.start());
		assert.strictEqual(control.grant.get(), undefined);
		exit.fire();
		await control.start();
		await control.stop();
	});

	for (const cause of ['expiry', 'withdrawal', 'replacement', 'identity', 'exit'] as const) {
		test(`withdraws approval without traffic on ${cause}`, () => runWithFakedTimers({ useFakeTimers: true }, async () => {
			const fixture = setupAccess();
			const { control, first, starts, registration, exit, expired } = fixture;
			await control.start();
			const decision = control.request(first, 'binding', () => { });
			await starts.complete();
			await fixture.confirm();
			assert.ok(await decision);
			const grant = control.grant.get();
			assert.ok(grant);
			switch (cause) {
				case 'expiry': await timeout(grant.expiresAt - Date.now() + 1); break;
				case 'withdrawal': registration.set(undefined, undefined); break;
				case 'replacement': registration.set({ owner: 'owner', environmentId: 'env' }, undefined); break;
				case 'identity': expired.fire(); break;
				case 'exit': exit.fire(); break;
			}
			assert.strictEqual(control.grant.get(), undefined);
			await control.stop();
			assert.deepStrictEqual([control.owns(first, grant), fixture.stopped], [false, 1]);
		}));
	}
});
