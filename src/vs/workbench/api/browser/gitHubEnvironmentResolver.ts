/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { isCancellationError } from '../../../base/common/errors.js';
import { localize } from '../../../nls.js';
import { AgentHostClientConnectionKind } from '../../../platform/agentHost/common/agentHostTelemetry.js';
import type { IAgentConnection } from '../../../platform/agentHost/common/agentService.js';
import { cloudSandboxAddress, CloudSandboxAuthenticationRequiredError, CloudSandboxRequestError } from '../../../platform/agentHost/common/cloudSandboxAgentHost.js';
import type { IMissionControlEnvironmentService } from '../../../platform/agentHost/common/missionControlEnvironment.js';
import { IRemoteAgentHostService, RemoteAgentHostEntryType } from '../../../platform/agentHost/common/remoteAgentHostService.js';

/** Admit a GitHub environment before workspace restoration, using the inventory that owns its relay. */
export async function resolveGitHubEnvironmentConnection(
	environmentId: string,
	environments: IMissionControlEnvironmentService,
	remoteHosts: IRemoteAgentHostService,
	token: CancellationToken,
): Promise<{ connection: IAgentConnection; account: string }> {
	const signInRequired = () => new Error(localize('githubEnvironment.signIn', "Sign in to GitHub with the account that shared this environment and try again."));
	const unavailable = () => new Error(localize('githubEnvironment.unavailable', "This GitHub environment is unavailable. Check that it is still shared with your GitHub account and try again."));
	const checkEnabled = () => {
		CancellationToken.throwIfCanceled(token);
		if (!environments.enabled) {
			throw new Error(localize('githubEnvironment.disabled', "GitHub Environments is disabled. Check that GitHub Environments and remote agent host connections are enabled and allowed by your organization."));
		}
	};
	const run = async (operation: () => Promise<void>) => {
		try {
			await raceCancellationError(operation(), token);
		} catch (error) {
			checkEnabled();
			if (error instanceof CloudSandboxAuthenticationRequiredError || error instanceof CloudSandboxRequestError && error.statusCode === 401) {
				throw signInRequired();
			}
			if (isCancellationError(error) || error instanceof CloudSandboxRequestError && (error.statusCode === 403 || error.statusCode === 404)) {
				throw unavailable();
			}
			throw new Error(localize('githubEnvironment.failed', "Could not connect to the GitHub environment. Check your network connection and make sure the application sharing the environment is running, then try again."));
		}
	};
	const requireAccount = (expected: string | undefined) => {
		checkEnabled();
		const account = environments.accountKey;
		if (!account) {
			throw signInRequired();
		}
		if (expected !== undefined && account !== expected) {
			throw new Error(localize('githubEnvironment.accountChanged', "The GitHub account changed. Select the environment again with the account that shared it."));
		}
		if (environments.ownEnvironmentId.get() === environmentId) {
			throw new Error(localize('githubEnvironment.self', "This GitHub environment is on this computer. Open the folder locally instead."));
		}
		return account;
	};

	checkEnabled();
	const previousAccount = environments.accountKey;
	await run(() => environments.initialize());
	const account = requireAccount(previousAccount);
	const requireOnlineHost = () => {
		requireAccount(account);
		const host = environments.hosts.get().find(candidate => candidate.id === environmentId);
		if (host?.kind !== 'user-local') {
			throw unavailable();
		}
		if (host.status !== 'online' || !environments.discoveredOnlineHostIds.get().has(environmentId)) {
			throw new Error(localize('githubEnvironment.offline', "This GitHub environment is not online. Start the application sharing it and try again."));
		}
	};

	// Even a live relay can outlast the account's access. Never admit it from cached host metadata.
	await run(() => environments.refresh(token));
	requireOnlineHost();
	await run(() => environments.connect(environmentId, token));
	requireOnlineHost();

	const address = cloudSandboxAddress(environmentId);
	const entry = remoteHosts.getEntryByAddress(address)?.connection;
	const connection = remoteHosts.getConnection(address);
	if (entry?.type !== RemoteAgentHostEntryType.CloudSandbox || entry.environmentKind !== 'user-local' || entry.environmentId !== environmentId
		|| connection?.clientConnectionKind !== AgentHostClientConnectionKind.MissionControl || connection.connectionAvailable?.get() === false) {
		throw new Error(localize('githubEnvironment.disconnected', "The GitHub environment connection is no longer available. Reconnect to the environment and try again."));
	}
	return { connection, account };
}
