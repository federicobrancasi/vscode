/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Emitter } from '../../../../../base/common/event.js';
import { constObservable } from '../../../../../base/common/observable.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { AgentHostClientConnectionKind } from '../../../../../platform/agentHost/common/agentHostTelemetry.js';
import { IAgentConnection } from '../../../../../platform/agentHost/common/agentService.js';
import { cloudSandboxAddress } from '../../../../../platform/agentHost/common/cloudSandboxAgentHost.js';
import { GitHubEnvironmentsAvailableContext, GitHubEnvironmentsEnabledSettingId, IMissionControlEnvironmentService } from '../../../../../platform/agentHost/common/missionControlEnvironment.js';
import { IRemoteAgentHostEntry, IRemoteAgentHostService, RemoteAgentHostConnectionStatus, RemoteAgentHostEntryType, RemoteAgentHostsEnabledSettingId } from '../../../../../platform/agentHost/common/remoteAgentHostService.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { ContextKeyService } from '../../../../../platform/contextkey/browser/contextKeyService.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILogService, NullLogService } from '../../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IProgressService, Progress } from '../../../../../platform/progress/common/progress.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { ChatContextKeys } from '../../common/actions/chatContextKeys.js';
import { GitHubEnvironmentRelayTestContribution, TEST_GITHUB_ENVIRONMENT_RELAY_ID, TestGitHubEnvironmentRelayAction } from '../../electron-browser/gitHubEnvironmentRelayTest.js';

suite('TestGitHubEnvironmentRelayAction', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createFixture() {
		const services = store.add(new TestInstantiationService());
		const configuration = new TestConfigurationService({ [RemoteAgentHostsEnabledSettingId]: true, [GitHubEnvironmentsEnabledSettingId]: true });
		const context = store.add(new ContextKeyService(configuration));
		const chat = ChatContextKeys.enabled.bindTo(context);
		chat.set(true);
		const available = GitHubEnvironmentsAvailableContext.bindTo(context);
		const online = new Set<string>();
		const inventory = { enabled: true, accountKey: 'account', discoveredOnlineHostIds: constObservable(online), ownEnvironmentId: constObservable('own') };
		const changes = store.add(new Emitter<void>());
		const hosts = new Map<string, { entry: IRemoteAgentHostEntry; client: IAgentConnection; connected: boolean }>();
		const picks: string[][] = [];
		const confirmations: string[] = [];
		const sent: string[] = [];
		const messages: string[] = [];
		const ui = {
			choice: 0, confirmed: true, cancel: false, settled: 0,
			onPick: () => { }, onConfirm: () => { }, reply: async (_token: CancellationToken) => { },
		};

		function add(id: string, name = id, kind: 'user-local' | 'sandbox' | 'direct' | 'passive' = 'user-local') {
			const address = cloudSandboxAddress(id);
			const entry: IRemoteAgentHostEntry = {
				name, connection: kind === 'direct' ? { type: RemoteAgentHostEntryType.WebSocket, address }
					: { type: RemoteAgentHostEntryType.CloudSandbox, address, environmentId: id, environmentKind: kind === 'sandbox' ? undefined : 'user-local' },
			};
			const client = upcastPartial<IAgentConnection>({
				clientId: id, clientConnectionKind: kind === 'direct' ? AgentHostClientConnectionKind.DirectWebSocket : AgentHostClientConnectionKind.MissionControl,
				initializeResult: constObservable({ protocolVersion: '1', serverSeq: 0, snapshots: [], _meta: kind === 'passive' ? { 'copilot.passive': true } : undefined }),
				testGitHubEnvironmentRelay(token) { sent.push(id); return ui.reply(token); },
			});
			const host = { entry, client, connected: true };
			online.add(id);
			hosts.set(address, host);
			changes.fire();
			return (connected: boolean) => {
				host.connected = connected;
				changes.fire();
			};
		}

		services.stub(IRemoteAgentHostService, {
			onDidChangeConnections: changes.event,
			get connections() {
				return [...hosts].map(([address, { entry, client, connected }]) => ({
					address, name: entry.name, clientId: client.clientId,
					status: connected ? RemoteAgentHostConnectionStatus.connected : RemoteAgentHostConnectionStatus.disconnected,
				}));
			},
			getEntryByAddress: address => hosts.get(address)?.entry,
			getConnection: address => hosts.get(address)?.connected ? hosts.get(address)?.client : undefined,
		});
		services.stub(IMissionControlEnvironmentService, inventory);
		services.stub(IContextKeyService, context);
		services.stub(ILogService, new NullLogService());
		services.stub(INotificationService, { info: message => messages.push(String(message)), warn: message => messages.push(String(message)) });
		services.stub(IQuickInputService, {}, 'pick', async (items: readonly IQuickPickItem[]) => {
			picks.push(items.map(item => item.label));
			ui.onPick();
			return items[ui.choice];
		});
		services.stub(IDialogService, {
			async confirm({ message }) {
				confirmations.push(message);
				ui.onConfirm();
				return { confirmed: ui.confirmed };
			},
		});
		services.stub(IProgressService, {
			async withProgress(_options, task, cancel) {
				const pending = task(Progress.None);
				if (ui.cancel) {
					cancel?.();
				}
				const result = await pending;
				ui.settled++;
				return result;
			},
		});
		const run = () => new TestGitHubEnvironmentRelayAction().run(services);
		return { add, run, ui, inventory, online, available, chat, picks, confirmations, sent, messages, changes };
	}

	test('registers only in local windows run from source', () => {
		const registered = (isBuilt: boolean, remoteAuthority?: string) => {
			const contribution = new GitHubEnvironmentRelayTestContribution(upcastPartial<IWorkbenchEnvironmentService>({ isBuilt, remoteAuthority }));
			const result = !!CommandsRegistry.getCommand(TEST_GITHUB_ENVIRONMENT_RELAY_ID);
			contribution.dispose();
			return result;
		};
		assert.deepStrictEqual([registered(false), registered(true), registered(false, 'ssh-remote+host')], [true, false, false]);
	});

	test('only sends to an explicitly picked and confirmed, connected remote user-local relay', async () => {
		const { add, run, ui, online, picks, confirmations, sent, messages } = createFixture();
		add('Laptop');
		add('Desktop');
		add('a', 'Shared');
		add('b', 'Shared');
		add('own');
		add('old');
		online.delete('old');
		add('offline')(false);
		add('passive', 'Passive', 'passive');
		add('sandbox', 'Sandbox', 'sandbox');
		add('direct', 'Direct', 'direct');
		ui.choice = -1;
		const canceled = await run();
		ui.choice = 1;
		ui.confirmed = false;
		const declined = await run();
		ui.confirmed = true;
		assert.deepStrictEqual({ outcomes: [canceled, declined, await run()], picks, confirmations, sent, messages }, {
			outcomes: ['canceled', 'canceled', 'passed'], picks: Array(3).fill(['Laptop', 'Desktop']),
			confirmations: Array(2).fill('Test the Relay to \'Desktop\'?'), sent: ['Desktop'], messages: ['The relay test to \'Desktop\' passed: a matching reply arrived.'],
		});
	});

	test('requires AI, availability, enabled inventory and an account even for direct command invocation', async () => {
		const { add, run, chat, available, inventory, picks } = createFixture();
		add('Laptop');
		chat.set(false);
		const results = [await run()];
		chat.set(true);
		available.set(false);
		results.push(await run());
		available.set(true);
		inventory.enabled = false;
		results.push(await run());
		inventory.enabled = true;
		inventory.accountKey = '';
		assert.deepStrictEqual([[...results, await run()], picks], [Array(4).fill('unavailable'), []]);
	});

	test('fails closed on duplicate names, replacement clients and soft reconnects during selection or confirmation', async () => {
		const { add, run, ui, picks, sent, changes } = createFixture();
		const connect = add('a', 'Laptop');
		const reconnect = () => { connect(false); connect(true); };
		ui.onPick = reconnect;
		const results = [await run()];
		ui.onPick = () => { };
		ui.onConfirm = reconnect;
		results.push(await run());
		ui.onConfirm = () => add('a', 'Laptop');
		results.push(await run());
		ui.onConfirm = () => add('b', 'Laptop');
		results.push(await run(), await run());
		assert.deepStrictEqual({ results, picks, sent, listening: changes.hasListeners() }, {
			results: Array(5).fill('failed'), picks: Array(4).fill(['Laptop']), sent: [], listening: false,
		});
	});

	test('rejects account changes before sending and before reporting success', async () => {
		const { add, run, ui, inventory, sent } = createFixture();
		add('Laptop');
		ui.onConfirm = () => { inventory.accountKey = 'other'; };
		const before = await run();
		ui.reply = async () => { inventory.accountKey = 'account'; };
		assert.deepStrictEqual([before, await run(), sent], ['failed', 'failed', ['Laptop']]);
	});

	test('failure and cancellation settle the progress callback without exposing errors or retrying', async () => {
		const { add, run, ui, sent, messages } = createFixture();
		add('Laptop');
		ui.reply = async () => { throw new Error('env_1 /Users/someone/secret'); };
		const failure = await run();
		ui.cancel = true;
		ui.reply = async token => {
			await Promise.resolve();
			CancellationToken.throwIfCanceled(token);
		};
		assert.deepStrictEqual([failure, await run(), ui.settled, sent, messages], ['failed', 'canceled', 2, ['Laptop', 'Laptop'], ['The relay test to \'Laptop\' failed: no matching reply arrived.']]);
	});
});
