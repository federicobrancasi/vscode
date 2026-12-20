/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Emitter } from '../../../../../base/common/event.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAgentHostService } from '../../../../../platform/agentHost/common/agentService.js';
import type { IMissionControlEditorAccess, MissionControlEditorAccessStatus } from '../../../../../platform/agentHost/common/missionControlEditorAccess.js';
import { GitHubEnvironmentsEnabledSettingId, IMissionControlAvailabilityService, IMissionControlSharingService } from '../../../../../platform/agentHost/common/missionControlEnvironment.js';
import type { GitHubEnvironmentsHostPolicyState } from '../../../../../platform/agentHost/common/missionControlRemoteControlPolicy.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { ContextKeyService } from '../../../../../platform/contextkey/browser/contextKeyService.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IConfirmation, IConfirmationResult, IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILogService, NullLogService } from '../../../../../platform/log/common/log.js';
import { INotificationService, NotificationMessage } from '../../../../../platform/notification/common/notification.js';
import { TestNotificationService } from '../../../../../platform/notification/test/common/testNotificationService.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { IHostService } from '../../../../services/host/browser/host.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService } from '../../../../services/statusbar/browser/statusbar.js';
import { ChatContextKeys } from '../../common/actions/chatContextKeys.js';
import { EditorAccessCanStartContext, EditorAccessOnContext, MissionControlEditorAccessContribution, MissionControlEditorAccessController, START_EDITOR_ACCESS_ID } from '../../electron-browser/missionControlEditorAccess.js';

class TestEditorAccess implements IMissionControlEditorAccess {
	private readonly _onDidChange = new Emitter<MissionControlEditorAccessStatus>();
	readonly onDidChange = this._onDidChange.event;
	readonly calls: string[] = [];
	status: MissionControlEditorAccessStatus = { state: 'off' };
	claimResult = true;
	/** Replaces the next snapshot, e.g. to resolve it after a newer change. */
	snapshot: Promise<MissionControlEditorAccessStatus> | undefined;

	getStatus(): Promise<MissionControlEditorAccessStatus> {
		const snapshot = this.snapshot;
		this.snapshot = undefined;
		return snapshot ?? Promise.resolve(this.status);
	}

	async start(): Promise<void> {
		this.calls.push('start');
	}

	async claim(requestId: string): Promise<boolean> {
		this.calls.push(`claim ${requestId}`);
		return this.claimResult;
	}

	async respond(requestId: string, approved: boolean): Promise<void> {
		this.calls.push(`respond ${requestId} ${approved}`);
	}

	async stop(): Promise<void> {
		this.calls.push('stop');
	}

	fire(status: MissionControlEditorAccessStatus): void {
		this.status = status;
		this._onDidChange.fire(status);
	}

	dispose(): void {
		this._onDidChange.dispose();
	}
}

/** Keeps each confirmation open until the test answers it or its token dismisses it. */
class TestDialogService extends mock<IDialogService>() {
	readonly messages: string[] = [];
	private _open: DeferredPromise<boolean> | undefined;

	override confirm(confirmation: IConfirmation): Promise<IConfirmationResult> {
		this.messages.push(confirmation.message);
		const answer = this._open = new DeferredPromise<boolean>();
		const listener = confirmation.token?.onCancellationRequested(() => answer.complete(false));
		return answer.p.then(confirmed => {
			listener?.dispose();
			return { confirmed };
		});
	}

	async answer(confirmed: boolean): Promise<void> {
		this._open?.complete(confirmed);
		await timeout(0);
	}
}

class TestStatusbarService extends mock<IStatusbarService>() {
	entry: IStatusbarEntry | undefined;

	override addEntry(entry: IStatusbarEntry): IStatusbarEntryAccessor {
		this.entry = entry;
		return {
			update: entry => this.entry = entry,
			dispose: () => this.entry = undefined,
		};
	}
}

class TestHostService extends mock<IHostService>() {
	private readonly _onDidChangeFocus = new Emitter<boolean>();
	override readonly onDidChangeFocus = this._onDidChangeFocus.event;
	override hasFocus: boolean;

	constructor(focused: boolean) {
		super();
		this.hasFocus = focused;
	}

	setFocus(focused: boolean): void {
		this.hasFocus = focused;
		this._onDidChangeFocus.fire(focused);
	}

	dispose(): void {
		this._onDidChangeFocus.dispose();
	}
}

class RecordingNotificationService extends TestNotificationService {
	readonly infos: NotificationMessage[] = [];

	override info(message: NotificationMessage) {
		this.infos.push(message);
		return super.info(message);
	}
}

suite('MissionControlEditorAccessController', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createFixture(options: { focused?: boolean } = {}) {
		const access = store.add(new TestEditorAccess());
		const configuration = new TestConfigurationService({ [GitHubEnvironmentsEnabledSettingId]: true });
		const contextKeyService = store.add(new ContextKeyService(configuration));
		const chatEnabled = ChatContextKeys.enabled.bindTo(contextKeyService);
		chatEnabled.set(true);
		const sharingState = observableValue<'disabled' | 'connecting' | 'enabled'>('sharingState', 'enabled');
		const hostPolicy = observableValue<GitHubEnvironmentsHostPolicyState | undefined>('hostPolicy', 'allowed');
		const dialogs = new TestDialogService();
		const notifications = new RecordingNotificationService();
		const statusbar = new TestStatusbarService();
		const host = store.add(new TestHostService(options.focused ?? true));
		const instantiation = store.add(new TestInstantiationService());
		instantiation.stub(IMissionControlSharingService, new class extends mock<IMissionControlSharingService>() {
			override readonly state = sharingState;
		}());
		instantiation.stub(IMissionControlAvailabilityService, { hostPolicy });
		instantiation.stub(IConfigurationService, configuration);
		instantiation.stub(IContextKeyService, contextKeyService);
		instantiation.stub(IDialogService, dialogs);
		instantiation.stub(INotificationService, notifications);
		instantiation.stub(IStatusbarService, statusbar);
		instantiation.stub(IHostService, host);
		instantiation.stub(ILogService, new NullLogService());
		const keys = () => [contextKeyService.getContextKeyValue(EditorAccessCanStartContext.key), contextKeyService.getContextKeyValue(EditorAccessOnContext.key), statusbar.entry?.command];
		const create = async () => {
			const controller = store.add(instantiation.createInstance(MissionControlEditorAccessController, access));
			await timeout(0);
			return controller;
		};
		return { access, chatEnabled, sharingState, hostPolicy, dialogs, notifications, instantiation, host, keys, create };
	}

	const expiresAt = Date.now() + 60 * 60 * 1000;
	const pending = (requestId: string): MissionControlEditorAccessStatus => ({ state: 'pending', expiresAt, requestId, clientLabel: 'Mac' });

	test('offers Start only while eligible and Stop while access is on', async () => {
		const fixture = createFixture();
		await fixture.create();
		const states = [fixture.keys()];
		fixture.sharingState.set('disabled', undefined);
		states.push(fixture.keys());
		fixture.sharingState.set('enabled', undefined);
		fixture.hostPolicy.set('requireSSOUnsatisfied', undefined);
		states.push(fixture.keys());
		fixture.hostPolicy.set('allowed', undefined);
		fixture.chatEnabled.set(false);
		states.push(fixture.keys());
		fixture.access.fire({ state: 'active', expiresAt });
		states.push(fixture.keys());
		fixture.access.fire({ state: 'unavailable' });
		states.push(fixture.keys());

		assert.deepStrictEqual(states, [
			[true, false, undefined],
			[false, false, undefined],
			[false, false, undefined],
			[false, false, undefined],
			[false, true, 'sessions.tunnelHost.stopTemporaryEditorAccess'],
			[false, false, undefined],
		]);
	});

	test('starts only after confirmation that still applies', async () => {
		const fixture = createFixture();
		const controller = await fixture.create();

		const canceled = controller.start();
		await timeout(0);
		await fixture.dialogs.answer(false);
		await canceled;

		const confirmed = controller.start();
		await timeout(0);
		await fixture.dialogs.answer(true);
		await confirmed;

		// Another window starts access while this one asks, which dismisses the confirmation.
		const stale = controller.start();
		await timeout(0);
		fixture.access.fire({ state: 'armed', expiresAt });
		await stale;

		assert.deepStrictEqual([fixture.access.calls, fixture.dialogs.messages.length], [['start'], 3]);
	});

	test('claims each request once in the focused window and answers it', async () => {
		const fixture = createFixture();
		await fixture.create();

		fixture.access.fire(pending('r1'));
		await timeout(0);
		await fixture.dialogs.answer(true);
		fixture.access.fire(pending('r1'));
		await timeout(0);
		fixture.access.fire(pending('r2'));
		await timeout(0);
		await fixture.dialogs.answer(false);

		assert.deepStrictEqual([fixture.access.calls, fixture.dialogs.messages.length], [['claim r1', 'respond r1 true', 'claim r2', 'respond r2 false'], 2]);
	});

	test('waits for focus and leaves a request claimed by another window', async () => {
		const fixture = createFixture({ focused: false });
		const controller = await fixture.create();
		fixture.access.claimResult = false;

		fixture.access.fire(pending('r1'));
		await timeout(0);
		const beforeFocus = [...fixture.access.calls];
		fixture.host.setFocus(true);
		await timeout(0);
		await controller.reviewRequest();

		assert.deepStrictEqual([beforeFocus, fixture.access.calls, fixture.dialogs.messages.length, fixture.notifications.infos.length], [[], ['claim r1'], 0, 1]);
	});

	test('never approves a request that is no longer current or eligible', async () => {
		const fixture = createFixture();
		await fixture.create();

		// Sharing stops while the owner reviews the request, so this window declines it.
		fixture.access.fire(pending('r1'));
		await timeout(0);
		fixture.sharingState.set('disabled', undefined);
		await timeout(0);

		// A newer request replaces the one under review, which gets no answer.
		fixture.sharingState.set('enabled', undefined);
		fixture.access.fire(pending('r2'));
		await timeout(0);
		fixture.access.fire(pending('r3'));
		await timeout(0);
		await fixture.dialogs.answer(true);

		assert.deepStrictEqual(fixture.access.calls, ['claim r1', 'respond r1 false', 'claim r2', 'claim r3', 'respond r3 true']);
	});

	test('keeps a newer status over a late snapshot', async () => {
		const fixture = createFixture();
		const snapshot = new DeferredPromise<MissionControlEditorAccessStatus>();
		fixture.access.snapshot = snapshot.p;
		await fixture.create();

		fixture.access.fire({ state: 'active', expiresAt });
		snapshot.complete({ state: 'off' });
		await timeout(0);

		assert.deepStrictEqual(fixture.keys(), [false, true, 'sessions.tunnelHost.stopTemporaryEditorAccess']);
	});

	test('registers its commands only in local windows with editor access', async () => {
		const fixture = createFixture();
		const registered = (missionControlEditorAccess: IMissionControlEditorAccess | undefined, remoteAuthority: string | undefined) => {
			fixture.instantiation.stub(IAgentHostService, { missionControlEditorAccess });
			fixture.instantiation.stub(IWorkbenchEnvironmentService, { remoteAuthority });
			const contribution = fixture.instantiation.createInstance(MissionControlEditorAccessContribution);
			const result = !!CommandsRegistry.getCommand(START_EDITOR_ACCESS_ID);
			contribution.dispose();
			return result;
		};

		const results = [registered(fixture.access, undefined), registered(fixture.access, 'ssh-remote+host'), registered(undefined, undefined)];
		await timeout(0);

		assert.deepStrictEqual(results, [true, false, false]);
	});
});
