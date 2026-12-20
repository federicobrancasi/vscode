/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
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

interface IRelayTarget {
	readonly address: string;
	readonly environmentId: string;
	readonly clientId: string;
	readonly label: string;
	readonly connection: IAgentConnection;
}

interface IRelayTargetPick extends IQuickPickItem {
	readonly target: IRelayTarget;
}

/**
 * The user's own GitHub environments that this window is already connected to over an active Mission Control relay.
 * Never includes the local agent host, direct, tunnel, sandbox or passive relay connections, and never connects.
 */
function getRelayTargets(remoteAgentHostService: IRemoteAgentHostService, inventory: IMissionControlEnvironmentService): IRelayTarget[] {
	const targets: IRelayTarget[] = [];
	const online = inventory.discoveredOnlineHostIds.get();
	const own = inventory.ownEnvironmentId.get();
	for (const info of remoteAgentHostService.connections) {
		const entry = remoteAgentHostService.getEntryByAddress(info.address)?.connection;
		if (!RemoteAgentHostConnectionStatus.isConnected(info.status) || entry?.type !== RemoteAgentHostEntryType.CloudSandbox
			|| entry.environmentKind !== 'user-local' || entry.environmentId === own || !online.has(entry.environmentId)) {
			continue;
		}
		const connection = remoteAgentHostService.getConnection(info.address);
		const initializeResult = connection?.initializeResult.get();
		if (!connection?.testGitHubEnvironmentRelay || connection.clientConnectionKind !== AgentHostClientConnectionKind.MissionControl
			|| connection.clientId !== info.clientId || !initializeResult || isPassiveRelayConnection(initializeResult)) {
			continue;
		}
		// The name falls back to the address, which identifies the environment.
		const name = info.name.trim();
		const label = name && name !== info.address ? name : localize('gitHubEnvironmentRelayTest.unnamed', "Unnamed GitHub Environment");
		targets.push({ address: info.address, environmentId: entry.environmentId, clientId: connection.clientId, label, connection });
	}
	return targets;
}

function isSameTarget(a: IRelayTarget, b: IRelayTarget): boolean {
	return a.address === b.address && a.environmentId === b.environmentId && a.clientId === b.clientId && a.connection === b.connection;
}

/**
 * Developer diagnostic: sends one test message over the relay of a GitHub environment the user picks and confirms, and
 * reports whether a matching reply arrived. Nothing is retried, shared or persisted, and editor access is never requested.
 */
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
		const remoteAgentHostService = accessor.get(IRemoteAgentHostService);
		const environmentService = accessor.get(IMissionControlEnvironmentService);
		const contextKeyService = accessor.get(IContextKeyService);
		const quickInputService = accessor.get(IQuickInputService);
		const dialogService = accessor.get(IDialogService);
		const progressService = accessor.get(IProgressService);
		const notificationService = accessor.get(INotificationService);
		const logService = accessor.get(ILogService);

		const isEnabled = () => contextKeyService.contextMatchesRules(PRECONDITION) && environmentService.enabled;
		if (!isEnabled()) {
			notificationService.info(localize('gitHubEnvironmentRelayTest.unavailable', "Testing the GitHub environment relay requires AI features, remote agent hosts and GitHub Environments."));
			return 'unavailable';
		}
		const account = environmentService.accountKey;
		const targets = account ? getRelayTargets(remoteAgentHostService, environmentService) : [];
		if (!targets.length) {
			notificationService.info(localize('gitHubEnvironmentRelayTest.noTargets', "Connect to one of your GitHub environments first. The relay test only uses an existing connection."));
			return 'unavailable';
		}

		const picked = await quickInputService.pick<IRelayTargetPick>(targets.map(target => ({ label: target.label, target })), {
			placeHolder: localize('gitHubEnvironmentRelayTest.pick', "Select a connected GitHub environment to test its relay"),
		});
		if (!picked) {
			return 'canceled';
		}
		const { target } = picked;
		const { confirmed } = await dialogService.confirm({
			message: localize('gitHubEnvironmentRelayTest.confirm', "Test the Relay to '{0}'?", target.label),
			detail: localize('gitHubEnvironmentRelayTest.confirmDetail', "Sends one test message over the existing connection and waits up to 10 seconds for its reply. Nothing is retried, shared or changed, and editor access is not requested."),
			primaryButton: localize({ key: 'gitHubEnvironmentRelayTest.test', comment: ['&& denotes a mnemonic'] }, "&&Test"),
		});
		if (!confirmed) {
			return 'canceled';
		}

		const isCurrent = () => {
			if (!isEnabled() || account !== environmentService.accountKey) {
				return false;
			}
			const current = getRelayTargets(remoteAgentHostService, environmentService).filter(candidate => candidate.label === target.label);
			return current.length === 1 && isSameTarget(current[0], target);
		};
		if (!isCurrent()) {
			notificationService.warn(localize('gitHubEnvironmentRelayTest.stale', "The relay test didn't run: '{0}' is no longer connected, changed, or can't be told apart from another GitHub environment.", target.label));
			return 'failed';
		}

		const { connection } = target;
		const cts = new CancellationTokenSource();
		try {
			await progressService.withProgress({
				location: ProgressLocation.Notification,
				title: localize('gitHubEnvironmentRelayTest.progress', "Testing the relay to '{0}'...", target.label),
				cancellable: true,
			}, async () => {
				if (!connection.testGitHubEnvironmentRelay) {
					throw new Error('The connection does not support the relay test.');
				}
				await connection.testGitHubEnvironmentRelay(cts.token);
			}, () => cts.cancel());
		} catch (error) {
			if (cts.token.isCancellationRequested && isCancellationError(error)) {
				return 'canceled';
			}
			// Errors may name the environment or its connection, so neither the log nor the notification includes them.
			logService.warn('[GitHubEnvironmentRelayTest] The relay test failed.');
			notificationService.warn(localize('gitHubEnvironmentRelayTest.failed', "The relay test to '{0}' failed: no matching reply arrived.", target.label));
			return 'failed';
		} finally {
			cts.dispose();
		}
		if (!isCurrent()) {
			notificationService.warn(localize('gitHubEnvironmentRelayTest.changed', "The GitHub account or connection changed during the relay test. Select the environment again."));
			return 'failed';
		}
		notificationService.info(localize('gitHubEnvironmentRelayTest.passed', "The relay test to '{0}' passed: a matching reply arrived.", target.label));
		return 'passed';
	}
}

/** Offers the relay test only in local desktop windows run from source, including the Agents window. */
export class GitHubEnvironmentRelayTestContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.gitHubEnvironmentRelayTest';

	constructor(
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
	) {
		super();
		if (environmentService.isBuilt !== false || environmentService.remoteAuthority) {
			return;
		}
		this._register(registerAction2(TestGitHubEnvironmentRelayAction));
	}
}
