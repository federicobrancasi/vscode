/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Support for the server protocol, not authorization to open a stream. */
export const GitHubEnvironmentServerCapabilityMetaKey = 'vscode.githubEnvironmentServer';

export function supportsGitHubEnvironmentServer(meta: Readonly<Record<string, unknown>> | undefined): boolean {
	return meta?.[GitHubEnvironmentServerCapabilityMetaKey] === 1;
}
