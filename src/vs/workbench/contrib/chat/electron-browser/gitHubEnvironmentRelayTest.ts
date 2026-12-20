/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isDefined } from '../../../../base/common/types.js';
import { localize, localize2 } from '../../../../nls.js';
import { Categories } from '../../../../platform/action/common/actionCommonCategories.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { AgentHostClientConnectionKind } from '../../../../platform/agentHost/common/agentHostTelemetry.js';
import type { IAgentConnection } from '../../../../platform/agentHost/common/agentService.js';
import { isPassiveRelayConnection } from '../../../../platform/agentHost/common/meta/relayConnectionMeta.js';
import { GitHubEnvironmentsAvailableContext, GitHubEnvironmentsEnabledSettingId, IMissionControlEnvironmentService } from '../../../../platform/agentHost/common/missionControlEnvironment.js';
import { IRemoteAgentHostService, RemoteAgentHostConnectionStatus, RemoteAgentHostEntryType, RemoteAgentHostsEnabledSettingId } from '../../../../platform/agentHost/common/remoteAgentHostService.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IProgressService, ProgressLocation } from '../../../../platform/progress/common/progress.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { ChatContextKeys } from '../common/actions/chatContextKeys.js';

export const TEST_GITHUB_ENVIRONMENT_RELAY_ID = 'workbench.action.chat.testGitHubEnvironmentRelay';

export type GitHubEnvironmentRelayTestOutcome = 'passed' | 'failed' | 'canceled' | 'unavailable';

const PRECONDITION = ContextKeyExpr.and(
	ChatContextKeys.enabled,
	ContextKeyExpr.not('config.chat.disableAIFeatures'),
	ContextKeyExpr.equals(`config.${RemoteAgentHostsEnabledSettingId}`, true),
	ContextKeyExpr.equals(`config.${GitHubEnvironmentsEnabledSettingId}`, true),
	GitHubEnvironmentsAvailableContext,
);

interface IRelayTarget extends IQuickPickItem {
	readonly address: string;
	readonly environmentId: string;
	readonly clientId: string;
	readonly connection: IAgentConnection;
}

/** Index existing writable relays by the name the user can confirm. Duplicate names stay ambiguous. */
function getRelayTargets(remote: IRemoteAgentHostService, inventory: IMissionControlEnvironmentService) {
	const targets = new Map<string, IRelayTarget | undefined>();
	const online = inventory.discoveredOnlineHostIds.get();
	const own = inventory.ownEnvironmentId.get();
	for (const { address, name: rawName, clientId, status } of remote.connections) {
		const entry = remote.getEntryByAddress(address)?.connection;
		if (!RemoteAgentHostConnectionStatus.isConnected(status) || entry?.type !== RemoteAgentHostEntryType.CloudSandbox
			|| entry.environmentKind !== 'user-local' || entry.environmentId === own || !online.has(entry.environmentId)) {
			continue;
		}
		const connection = remote.getConnection(address);
		const initializeResult = connection?.initializeResult.get();
		if (!connection?.testGitHubEnvironmentRelay || connection.clientConnectionKind !== AgentHostClientConnectionKind.MissionControl
			|| connection.clientId !== clientId || connection.connectionAvailable?.get() === false || !initializeResult || isPassiveRelayConnection(initializeResult)) {
			continue;
		}
		const name = rawName.trim();
		const label = name && name !== address ? name : localize('gitHubEnvironmentRelayTest.unnamed', "Unnamed GitHub Environment");
		targets.set(label, targets.has(label) ? undefined : { label, address, environmentId: entry.environmentId, clientId, connection });
	}
	return targets;
}

/** Sends one confirmed diagnostic notification without requesting editor access. */
export class TestGitHubEnvironmentRelayAction extends Action2 {

	constructor() {
		super({
			id: TEST_GITHUB_ENVIRONMENT_RELAY_ID,
			title: localize2('gitHubEnvironmentRelayTest.title', "Test GitHub Environment Relay"),
			category: Categories.Developer,
			f1: true,
			precondition: PRECONDITION,
		});
	}

	async run(accessor: ServicesAccessor): Promise<GitHubEnvironmentRelayTestOutcome> {
		const remote = accessor.get(IRemoteAgentHostService);
		const inventory = accessor.get(IMissionControlEnvironmentService);
		const contextKeyService = accessor.get(IContextKeyService);
		const quickInputService = accessor.get(IQuickInputService);
		const dialogService = accessor.get(IDialogService);
		const progressService = accessor.get(IProgressService);
		const notificationService = accessor.get(INotificationService);
		const logService = accessor.get(ILogService);

		const isEnabled = () => contextKeyService.contextMatchesRules(PRECONDITION) && inventory.enabled;
		if (!isEnabled()) {
			notificationService.info(localize('gitHubEnvironmentRelayTest.unavailable', "Testing the GitHub environment relay requires AI features, remote agent hosts and GitHub Environments."));
			return 'unavailable';
		}
		const account = inventory.accountKey;
		const targets = account && getRelayTargets(remote, inventory);
		if (!targets || !targets.size) {
			notificationService.info(localize('gitHubEnvironmentRelayTest.noTargets', "Connect to one of your GitHub environments first. The relay test only uses an existing connection."));
			return 'unavailable';
		}
		const choices = [...targets.values()].filter(isDefined);
		if (!choices.length) {
			notificationService.warn(localize('gitHubEnvironmentRelayTest.ambiguous', "The connected GitHub environments have duplicate names. Give them distinct names and try again."));
			return 'failed';
		}

		const store = new DisposableStore();
		try {
			// A soft reconnect replaces the transport without replacing the client or its ID.
			store.add(remote.onDidChangeConnections(() => {
				for (const choice of choices) {
					if (remote.getConnection(choice.address) !== choice.connection) {
						targets.delete(choice.label);
					}
				}
			}));
			const target = await quickInputService.pick<IRelayTarget>(choices, {
				placeHolder: localize('gitHubEnvironmentRelayTest.pick', "Select a connected GitHub environment to test its relay"),
			});
			if (!target) {
				return 'canceled';
			}
			const { label, connection } = target;
			const isCurrent = () => {
				if (!targets.has(label) || !isEnabled() || account !== inventory.accountKey) {
					return false;
				}
				const current = getRelayTargets(remote, inventory).get(label);
				return current?.connection === connection && current.address === target.address
					&& current.clientId === target.clientId && current.environmentId === target.environmentId;
			};
			const changed = () => {
				notificationService.warn(localize('gitHubEnvironmentRelayTest.changed', "The GitHub account or connection changed, or the environment name is ambiguous. Select the environment again."));
				return 'failed' as const;
			};
			if (!isCurrent()) {
				return changed();
			}
			const { confirmed } = await dialogService.confirm({
				message: localize('gitHubEnvironmentRelayTest.confirm', "Test the Relay to '{0}'?", label),
				detail: localize('gitHubEnvironmentRelayTest.confirmDetail', "Sends one test message over the existing connection and waits up to 10 seconds for its reply. Nothing is retried, shared or changed, and editor access is not requested."),
				primaryButton: localize({ key: 'gitHubEnvironmentRelayTest.test', comment: ['&& denotes a mnemonic'] }, "&&Test"),
			});
			if (!confirmed) {
				return 'canceled';
			}
			const cts = store.add(new CancellationTokenSource());
			return await progressService.withProgress<GitHubEnvironmentRelayTestOutcome>({
				location: ProgressLocation.Notification,
				title: localize('gitHubEnvironmentRelayTest.progress', "Testing the relay to '{0}'...", label),
				cancellable: true,
			}, async () => {
				if (!isCurrent() || !connection.testGitHubEnvironmentRelay) {
					return changed();
				}
				// Keep connection errors out of the progress service's asynchronous cleanup and logs.
				try {
					await connection.testGitHubEnvironmentRelay(cts.token);
				} catch (error) {
					if (cts.token.isCancellationRequested && isCancellationError(error)) {
						return 'canceled';
					}
					logService.warn('[GitHubEnvironmentRelayTest] The relay test failed.');
					notificationService.warn(localize('gitHubEnvironmentRelayTest.failed', "The relay test to '{0}' failed: no matching reply arrived.", label));
					return 'failed';
				}
				if (!isCurrent()) {
					return changed();
				}
				notificationService.info(localize('gitHubEnvironmentRelayTest.passed', "The relay test to '{0}' passed: a matching reply arrived.", label));
				return 'passed';
			}, () => cts.cancel());
		} finally {
			store.dispose();
		}
	}
}

/** Offers the relay test only in local desktop windows run from source, including the Agents window. */
export class GitHubEnvironmentRelayTestContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.gitHubEnvironmentRelayTest';

	constructor(@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService) {
		super();
		if (environmentService.isBuilt === false && !environmentService.remoteAuthority) {
			this._register(registerAction2(TestGitHubEnvironmentRelayAction));
		}
	}
}
