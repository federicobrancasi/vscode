/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isUUID } from '../../../base/common/uuid.js';

export const gitHubEnvironmentRelayTestMethod = 'vscode/githubEnvironmentRelayTest';
export const transportBenchmarkMethod = 'vscode/githubEnvironmentTransportBenchmark';
export type GitHubEnvironmentRelayTestFrame = { readonly kind: 'ping' | 'pong'; readonly nonce: string };

/** This diagnostic never carries server frames or arbitrary echo data. */
export function readGitHubEnvironmentRelayTestFrame(value: unknown): GitHubEnvironmentRelayTestFrame | undefined {
	if (!isFrameObject(value) || (value.kind !== 'ping' && value.kind !== 'pong') || typeof value.nonce !== 'string' || !isUUID(value.nonce) || Object.keys(value).length !== 2) {
		return undefined;
	}
	return { kind: value.kind, nonce: value.nonce };
}

export const gitHubEnvironmentServerMethod = 'vscode/githubEnvironmentServer/frame';
export const gitHubEnvironmentAccessLifetime = 15 * 60_000;
export const gitHubEnvironmentFrameBytes = 16 * 1024;
export const gitHubEnvironmentWindowBytes = 512 * 1024;
export const gitHubEnvironmentMaxStreams = 8;

/** Offsets and credit count decoded bytes, not relay envelopes or acknowledgements. */
export type GitHubEnvironmentStreamFrame =
	| { readonly kind: 'data'; readonly stream: number; readonly offset: number; readonly data: string }
	| { readonly kind: 'credit'; readonly stream: number; readonly consumed: number }
	| { readonly kind: 'end' | 'reset'; readonly stream: number };

export type GitHubEnvironmentServerFrame = { readonly binding: string } & (
	| { readonly kind: 'bind' }
	| { readonly kind: 'bound'; readonly connectionToken: string; readonly expiresAt: number }
	| { readonly kind: 'revoke' }
	| { readonly kind: 'open'; readonly stream: number }
	| { readonly kind: 'ready'; readonly stream: number }
	| GitHubEnvironmentStreamFrame
);

function isOffset(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isFrameObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** VS Code Server's token alphabet with the editor protocol's wire limit. */
export function isGitHubEnvironmentServerToken(value: unknown): value is string {
	return typeof value === 'string' && /^[0-9A-Za-z_-]{1,1024}$/.test(value);
}

export function readGitHubEnvironmentServerFrame(value: unknown): GitHubEnvironmentServerFrame | undefined {
	if (!isFrameObject(value) || typeof value.binding !== 'string' || !isUUID(value.binding)) {
		return undefined;
	}
	const { binding, kind } = value;
	if (kind === 'bind' || kind === 'revoke') {
		return { binding, kind };
	}
	if (kind === 'bound' && isGitHubEnvironmentServerToken(value.connectionToken) && isOffset(value.expiresAt)) {
		return { binding, kind, connectionToken: value.connectionToken, expiresAt: value.expiresAt };
	}
	if (!isOffset(value.stream) || value.stream === 0) {
		return undefined;
	}
	const stream = value.stream;
	switch (kind) {
		case 'open':
		case 'ready':
		case 'end':
		case 'reset':
			return { binding, kind, stream };
		case 'data':
			if (isOffset(value.offset) && typeof value.data === 'string'
				&& value.data.length > 0 && value.data.length <= 4 * Math.ceil(gitHubEnvironmentFrameBytes / 3)) {
				return { binding, kind, stream, offset: value.offset, data: value.data };
			}
			break;
		case 'credit':
			if (isOffset(value.consumed)) {
				return { binding, kind, stream, consumed: value.consumed };
			}
			break;
	}
	return undefined;
}
