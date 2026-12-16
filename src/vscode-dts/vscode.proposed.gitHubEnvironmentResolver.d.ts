/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

declare module 'vscode' {
	export namespace workspace {
		/**
		 * Resolve the current GitHub Environment authority to its authorized
		 * remote server. Only available to the developing Remote - Tunnels resolver.
		 * Requires the resolvers proposal. Resolving another authority is not allowed.
		 */
		export function resolveGitHubEnvironment(authority: string, token: CancellationToken): Thenable<ManagedResolvedAuthority>;
	}
}
