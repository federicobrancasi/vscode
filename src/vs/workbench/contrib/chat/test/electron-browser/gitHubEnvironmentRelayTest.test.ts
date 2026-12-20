/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { constObservable, IObservable } from '../../../../../base/common/observable.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { AgentHostClientConnectionKind } from '../../../../../platform/agentHost/common/agentHostTelemetry.js';
import { IAgentConnection } from '../../../../../platform/agentHost/common/agentService.js';
import { GitHubEnvironmentsAvailableContext, GitHubEnvironmentsEnabledSettingId, IMissionControlEnvironmentService } from '../../../../../platform/agentHost/common/missionControlEnvironment.js';
import { IRemoteAgentHostCloudSandboxConnection, IRemoteAgentHostConnectionInfo, IRemoteAgentHostEntry, IRemoteAgentHostService, IRemoteAgentHostWebSocketConnection, RemoteAgentHostConnectionStatus, RemoteAgentHostEntryType, RemoteAgentHostsEnabledSettingId } from '../../../../../platform/agentHost/common/remoteAgentHostService.js';
import type { InitializeResult } from '../../../../../platform/agentHost/common/state/protocol/common/commands.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { ContextKeyService } from '../../../../../platform/contextkey/browser/contextKeyService.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IConfirmation, IConfirmationResult, IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILogService, NullLogService } from '../../../../../platform/log/common/log.js';
import { INotification, INotificationHandle, INotificationService } from '../../../../../platform/notification/common/notification.js';
import { TestNotificationService } from '../../../../../platform/notification/test/common/testNotificationService.js';
import { IProgress, IProgressOptions, IProgressService, IProgressStep, Progress } from '../../../../../platform/progress/common/progress.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { ChatContextKeys } from '../../common/actions/chatContextKeys.js';
import { GitHubEnvironmentRelayTestContribution, TEST_GITHUB_ENVIRONMENT_RELAY_ID, TestGitHubEnvironmentRelayAction } from '../../electron-browser/gitHubEnvironmentRelayTest.js';

class TestConnection extends mock<IAgentConnection>() {
	override readonly initializeResult: IObservable<InitializeResult | undefined>;
	tests = 0;
	reply = async () => { };

	constructor(override readonly clientId: string, override readonly clientConnectionKind: AgentHostClientConnectionKind = AgentHostClientConnectionKind.MissionControl, passive = false) {
		super();
		this.initializeResult = constObservable<InitializeResult | undefined>({ protocolVersion: '1', serverSeq: 0, snapshots: [], _meta: passive ? { 'copilot.passive': true } : undefined });
	}

	override testGitHubEnvironmentRelay(): Promise<void> {
		this.tests++;
		return this.reply();
	}
}

class TestRemoteAgentHostService extends mock<IRemoteAgentHostService>() {
	override connections: IRemoteAgentHostConnectionInfo[] = [];
	private readonly _hosts = new Map<string, { readonly entry: IRemoteAgentHostEntry; readonly client: IAgentConnection | undefined }>();

	set(name: string, connection: IRemoteAgentHostCloudSandboxConnection | IRemoteAgentHostWebSocketConnection, client: IAgentConnection | undefined): void {
		this._hosts.set(connection.address, { entry: { name, connection }, client });
		this.connections = [...this._hosts].map(([address, host]) => ({
			address, name: host.entry.name, clientId: host.client?.clientId,
			status: host.client ? RemoteAgentHostConnectionStatus.connected : RemoteAgentHostConnectionStatus.disconnected,
		}));
	}

	override getEntryByAddress(address: string): IRemoteAgentHostEntry | undefined {
		return this._hosts.get(address)?.entry;
	}

	override getConnection(address: string): IAgentConnection | undefined {
		return this._hosts.get(address)?.client;
	}
}

class TestDialogService extends mock<IDialogService>() {
	readonly messages: string[] = [];
	confirmed = true;
	onConfirm = () => { };

	override async confirm(confirmation: IConfirmation): Promise<IConfirmationResult> {
		this.messages.push(confirmation.message);
		this.onConfirm();
		return { confirmed: this.confirmed };
	}
}

class TestProgressService extends mock<IProgressService>() {
	override withProgress<R>(_options: IProgressOptions, task: (progress: IProgress<IProgressStep>) => Promise<R>): Promise<R> {
		return task(Progress.None);
	}
}

class RecordingNotificationService extends TestNotificationService {
	readonly messages: string[] = [];

	override notify(notification: INotification): INotificationHandle {
		this.messages.push(String(notification.message));
		return super.notify(notification);
	}
}

function userLocal(id: string): IRemoteAgentHostCloudSandboxConnection {
	return { type: RemoteAgentHostEntryType.CloudSandbox, address: `cloudsandbox:${id}`, environmentId: id, environmentKind: 'user-local' };
}

suite('TestGitHubEnvironmentRelayAction', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createFixture() {
		const configuration = new TestConfigurationService({ [RemoteAgentHostsEnabledSettingId]: true, [GitHubEnvironmentsEnabledSettingId]: true });
		const contextKeyService = store.add(new ContextKeyService(configuration));
		ChatContextKeys.enabled.bindTo(contextKeyService).set(true);
		GitHubEnvironmentsAvailableContext.bindTo(contextKeyService);
		const remote = new TestRemoteAgentHostService();
		const inventory = {
			enabled: true, accountKey: 'account',
			discoveredOnlineHostIds: constObservable(new Set(['env_1', 'env_2', 'env_3', 'env_4', 'env_5', 'own'])),
			ownEnvironmentId: constObservable('own'),
		};
		const dialogs = new TestDialogService();
		const notifications = new RecordingNotificationService();
		const picks: string[][] = [];
		const picker = { choose: (items: readonly IQuickPickItem[]): IQuickPickItem | undefined => items[0] };
		const instantiation = store.add(new TestInstantiationService());
		instantiation.stub(IRemoteAgentHostService, remote);
		instantiation.stub(IMissionControlEnvironmentService, inventory);
		instantiation.stub(IContextKeyService, contextKeyService);
		instantiation.stub(IDialogService, dialogs);
		instantiation.stub(IProgressService, new TestProgressService());
		instantiation.stub(INotificationService, notifications);
		instantiation.stub(ILogService, new NullLogService());
		instantiation.stub(IQuickInputService, new class extends mock<IQuickInputService>() { }());
		instantiation.stub(IQuickInputService, 'pick', async (items: readonly IQuickPickItem[]) => {
			picks.push(items.map(item => item.label));
			return picker.choose(items);
		});
		const run = () => instantiation.invokeFunction(accessor => new TestGitHubEnvironmentRelayAction().run(accessor));
		return { remote, inventory, dialogs, notifications, picks, picker, instantiation, run };
	}

	test('registers the command only in local windows run from source', () => {
		const fixture = createFixture();
		const registered = (isBuilt: boolean, remoteAuthority: string | undefined) => {
			fixture.instantiation.stub(IWorkbenchEnvironmentService, { isBuilt, remoteAuthority });
			const contribution = fixture.instantiation.createInstance(GitHubEnvironmentRelayTestContribution);
			const result = !!CommandsRegistry.getCommand(TEST_GITHUB_ENVIRONMENT_RELAY_ID);
			contribution.dispose();
			return result;
		};

		assert.deepStrictEqual([registered(false, undefined), registered(true, undefined), registered(false, 'ssh-remote+host')], [true, false, false]);
	});

	test('tests only the connected user-local environment that the user picks and confirms', async () => {
		const fixture = createFixture();
		const laptop = new TestConnection('laptop');
		const desktop = new TestConnection('desktop');
		const others = [
			new TestConnection('passive', AgentHostClientConnectionKind.MissionControl, true),
			new TestConnection('sandbox'),
			new TestConnection('direct', AgentHostClientConnectionKind.DirectWebSocket),
		];
		fixture.remote.set('Laptop', userLocal('env_1'), laptop);
		fixture.remote.set('Desktop', userLocal('env_2'), desktop);
		fixture.remote.set('Passive', userLocal('env_3'), others[0]);
		fixture.remote.set('Sandbox', { type: RemoteAgentHostEntryType.CloudSandbox, address: 'cloudsandbox:env_4', environmentId: 'env_4' }, others[1]);
		fixture.remote.set('Direct', { type: RemoteAgentHostEntryType.WebSocket, address: 'localhost:4321' }, others[2]);
		fixture.remote.set('Offline', userLocal('env_5'), undefined);
		fixture.picker.choose = items => items[1];

		fixture.dialogs.confirmed = false;
		const declined = await fixture.run();
		fixture.dialogs.confirmed = true;
		const confirmed = await fixture.run();

		assert.deepStrictEqual({
			outcomes: [declined, confirmed],
			picks: fixture.picks,
			tests: [laptop, desktop, ...others].map(connection => connection.tests),
			notifications: fixture.notifications.messages,
		}, {
			outcomes: ['canceled', 'passed'],
			picks: [['Laptop', 'Desktop'], ['Laptop', 'Desktop']],
			tests: [0, 1, 0, 0, 0],
			notifications: ['The relay test to \'Desktop\' passed: a matching reply arrived.'],
		});
	});

	test('reports a bounded failure without retrying', async () => {
		const fixture = createFixture();
		const laptop = new TestConnection('laptop');
		laptop.reply = async () => { throw new Error('env_1 /Users/someone/secret'); };
		fixture.remote.set('Laptop', userLocal('env_1'), laptop);

		const outcome = await fixture.run();

		assert.deepStrictEqual([outcome, laptop.tests, fixture.notifications.messages], ['failed', 1, ['The relay test to \'Laptop\' failed: no matching reply arrived.']]);
	});

	test('lists only discovered remote environments and aborts on an account change', async () => {
		const fixture = createFixture();
		const target = new TestConnection('desktop');
		fixture.remote.set('This Computer', userLocal('own'), new TestConnection('local'));
		fixture.remote.set('Outdated', userLocal('old'), new TestConnection('old'));
		fixture.remote.set('Desktop', userLocal('env_1'), target);
		fixture.dialogs.onConfirm = () => { fixture.inventory.accountKey = 'another-account'; };
		const beforeSend = await fixture.run();
		const sent = target.tests;
		fixture.dialogs.onConfirm = () => { };
		target.reply = async () => { fixture.inventory.accountKey = 'account'; };
		const afterSend = await fixture.run();
		assert.deepStrictEqual({ picks: fixture.picks, beforeSend, sent, afterSend, total: target.tests }, {
			picks: [['Desktop'], ['Desktop']], beforeSend: 'failed', sent: 0, afterSend: 'failed', total: 1,
		});
	});

	test('fails closed when unavailable, stale or ambiguous', async () => {
		const fixture = createFixture();
		const laptop = new TestConnection('laptop');
		const reconnected = new TestConnection('reconnected');
		fixture.remote.set('Laptop', userLocal('env_1'), laptop);

		fixture.inventory.enabled = false;
		const unavailable = await fixture.run();
		fixture.inventory.enabled = true;

		// The connection is replaced while the user confirms.
		fixture.dialogs.onConfirm = () => fixture.remote.set('Laptop', userLocal('env_1'), reconnected);
		const stale = await fixture.run();
		fixture.dialogs.onConfirm = () => { };

		const twin = new TestConnection('twin');
		fixture.remote.set('Laptop', userLocal('env_2'), twin);
		const ambiguous = await fixture.run();

		assert.deepStrictEqual({
			outcomes: [unavailable, stale, ambiguous],
			picks: fixture.picks,
			tests: [laptop, reconnected, twin].map(connection => connection.tests),
		}, {
			outcomes: ['unavailable', 'failed', 'failed'],
			picks: [['Laptop'], ['Laptop', 'Laptop']],
			tests: [0, 0, 0],
		});
	});
});
