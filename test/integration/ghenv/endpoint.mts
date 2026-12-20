/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { serviceBoundary } from './serviceBoundary.mjs';

/** One editor's bridge to its own simulated service. Only the outer Web PubSub socket crosses it. */
export function createEndpoint(resources: DisposableStore) {
	const root = process.env.GHENV_TEST_ROOT;
	const directory = root && isAbsolute(root) && lstatSync(root);
	if (!root || !directory || !directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o777) !== 0o700) {
		throw new Error('Expected a private fixture directory');
	}
	const auth = join(root, 'server.auth');
	const connectionToken = lstatSync(auth).isFile() ? readFileSync(auth, 'utf8').trim() : '';
	if (!connectionToken) {
		throw new Error('Missing fixture token');
	}
	let service: ReturnType<typeof serviceBoundary> | undefined;
	return async (command: string, arg?: unknown) => {
		if (arg !== undefined && typeof arg !== 'string') {
			throw new Error('Unexpected fixture argument');
		}
		service ??= serviceBoundary(resources, join(root, 'server.sock'), connectionToken);
		return (await service)(command, arg);
	};
}
