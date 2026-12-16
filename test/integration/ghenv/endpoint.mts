/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import type { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { fixtureProtocol } from './protocol.mjs';
import { serviceBoundary } from './serviceBoundary.mjs';

interface Handle {
	readonly id: number;
	readonly socket: Socket;
	readonly reader: AsyncIterator<Buffer>;
	readonly seen: Set<string>;
	reading?: boolean;
	closed?: boolean;
	pending?: Promise<void>;
}

export function createEndpoint(resources: DisposableStore) {
	const root = process.env.GHENV_TEST_ROOT;
	const directory = root && isAbsolute(root) && lstatSync(root);
	if (!root || !directory || !directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o777) !== 0o700) {
		throw new Error('Expected a private fixture directory');
	}
	const auth = join(root, 'server.auth');
	const path = join(root, 'server.sock');
	const connectionToken = lstatSync(auth).isFile() ? readFileSync(auth, 'utf8').trim() : '';
	if (!connectionToken) {
		throw new Error('Missing fixture token');
	}

	const handles = new Map<number, Handle>();
	resources.add({
		dispose: () => {
			for (const handle of handles.values()) {
				handle.socket.destroy();
			}
		}
	});
	const totals = { opens: 0, readBytes: 0, writeBytes: 0 };
	function count(handle: Handle, direction: 'read' | 'write', bytes: number) {
		totals[`${direction}Bytes`] += bytes;
		if (bytes && !handle.seen.has(direction)) {
			handle.seen.add(direction);
			process.stdout.write(`GHENV_FIXTURE ${JSON.stringify({ id: handle.id, direction, ...totals })}\n`);
		}
	}

	async function invoke(command: string, arg?: number | [number, VSBuffer]) {
		if (command === 'info') {
			return connectionToken;
		}
		if (command === 'open') {
			if (!lstatSync(path).isSocket()) {
				throw new Error('Expected a fixture socket');
			}
			const socket = createConnection({ path });
			socket.on('error', () => socket.destroy());
			await once(socket, 'connect');
			const id = ++totals.opens;
			handles.set(id, { id, socket, reader: socket[Symbol.asyncIterator](), seen: new Set() });
			socket.once('close', () => handles.delete(id));
			return id;
		}
		const id = Array.isArray(arg) ? arg[0] : arg;
		if (typeof id !== 'number') {
			throw new Error('Missing fixture handle');
		}
		const handle = handles.get(id);
		if (!handle) {
			if (command === 'close' || command === 'read') {
				return;
			}
			throw new Error('Unknown fixture handle');
		}
		const { socket } = handle;
		switch (command) {
			case 'read':
				if (handle.reading) {
					throw new Error('Fixture read already pending');
				}
				handle.reading = true;
				try {
					const { done, value } = await handle.reader.next();
					if (!done && !handle.closed) {
						count(handle, command, value.byteLength);
						return VSBuffer.wrap(value);
					}
				} catch (error) {
					if (!handle.closed) {
						throw error;
					}
				} finally {
					handle.reading = false;
				}
				return;
			case 'write': {
				const data = Array.isArray(arg) ? arg[1] : undefined;
				if (!(data instanceof VSBuffer) || socket.writableNeedDrain) {
					throw new Error('Invalid or backpressured fixture write');
				}
				handle.pending = new Promise<void>((resolve, reject) => {
					socket.write(data.buffer, error => error ? reject(error) : resolve());
				});
				await handle.pending;
				count(handle, command, data.byteLength);
				return;
			}
			case 'drain':
				return handle.pending;
			case 'end':
				socket.end();
				return;
			case 'close':
				handle.closed = true;
				handles.delete(id);
				socket.destroy();
				return;
			default:
				throw new Error('Unknown fixture command');
		}
	}

	let lane: ReturnType<typeof fixtureProtocol> | undefined;
	let service: ReturnType<typeof serviceBoundary> | undefined;
	return async (command: string, arg?: number | string | [number, VSBuffer]) => {
		if (process.env.GHENV_FIXTURE_TRANSPORT === 'service') {
			service ??= serviceBoundary(resources, path, connectionToken);
			return (await service)(command, typeof arg === 'string' ? arg : undefined);
		}
		if (typeof arg === 'string') {
			throw new Error('Unexpected service frame');
		}
		if (process.env.GHENV_FIXTURE_TRANSPORT === 'relay') {
			lane ??= fixtureProtocol(invoke, resources);
			const call = await lane;
			if (command !== 'info') {
				return call(command, arg);
			}
		}
		return invoke(command, arg);
	};
}
