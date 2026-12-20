/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import { createServer, type Server, type Socket } from 'net';
import { tmpdir } from 'os';
import { DeferredPromise, raceCancellationError } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { basename, dirname, join } from '../../../../base/common/path.js';
import { createRandomIPCHandle } from '../../../../base/parts/ipc/node/ipc.net.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import type { IGitHubEnvironmentServerStream } from '../../common/agentService.js';
import { MissionControlServerEndpoint } from '../../node/missionControl/missionControlServerEndpoint.js';

const isWindows = process.platform === 'win32';
const invalidPath = 'Expected a private local VS Code Server socket or named pipe';
const notPrivate = 'The VS Code Server socket is not private to the current user';
const closed = 'VS Code Server stream closed';

function outcome(promise: Promise<VSBuffer | void | undefined>): Promise<string | undefined> {
	return promise.then(value => value?.toString(), (error: Error) => isCancellationError(error) ? 'cancelled' : error.message);
}

function opened(promise: Promise<IGitHubEnvironmentServerStream>): Promise<string | undefined> {
	return outcome(promise.then(stream => {
		stream.dispose();
		return VSBuffer.fromString('opened');
	}));
}

function construct(socketPath: string, connectionToken = 'fixture-token'): string {
	try {
		new MissionControlServerEndpoint(socketPath, connectionToken).dispose();
		return 'accepted';
	} catch (error) {
		return (error as Error).message;
	}
}

suite('MissionControlServerEndpoint', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const servers: Server[] = [];
	const sockets = new Set<Socket>();
	const directories: string[] = [];

	teardown(async () => {
		for (const socket of sockets) {
			socket.destroy();
		}
		sockets.clear();
		await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
		await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
	});

	/** Listens on a generated pipe, or a socket in a fresh directory with the given mode. */
	async function listen(onConnection: (socket: Socket) => void = () => { }, directoryMode = 0o700): Promise<string> {
		let path = createRandomIPCHandle();
		if (!isWindows) {
			const directory = await fs.mkdtemp(join(tmpdir(), 'vscode-mcse-'));
			directories.push(directory);
			await fs.chmod(directory, directoryMode);
			path = join(directory, 's.sock');
		}
		const server = createServer({ allowHalfOpen: true }, socket => {
			sockets.add(socket);
			socket.on('error', () => { });
			socket.on('close', () => sockets.delete(socket));
			onConnection(socket);
		});
		servers.push(server);
		await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve));
		return path;
	}

	function open(socketPath: string): Promise<string | undefined> {
		const endpoint = store.add(new MissionControlServerEndpoint(socketPath, 'fixture-token'));
		return opened(endpoint.openStream(CancellationToken.None));
	}

	(isWindows ? test.skip : test)('only opens a current-user socket in an owner-only directory', async () => {
		const path = await listen();
		const directory = dirname(path);
		const shared = await listen(undefined, 0o755);
		await fs.writeFile(join(directory, 'file'), '');
		await fs.symlink(path, join(directory, 'link'));

		assert.deepStrictEqual({
			paths: ['s.sock', `${directory}/../${basename(directory)}/s.sock`, '\\\\.\\pipe\\vscode-test'].map(target => construct(target)),
			tokens: ['', 'not a token', 'tökén', 'a'.repeat(1025)].map(token => construct(path, token)),
			opened: await Promise.all([join(directory, 'missing'), join(directory, 'file'), join(directory, 'link'), shared, path].map(open)),
		}, {
			paths: [invalidPath, invalidPath, invalidPath],
			tokens: Array(4).fill('Invalid VS Code Server connection token'),
			opened: ['Unable to find the VS Code Server socket (ENOENT)', notPrivate, notPrivate, notPrivate, 'opened'],
		});
	});

	(isWindows ? test : test.skip)('only opens a local named pipe', async () => {
		const path = await listen();

		assert.deepStrictEqual({
			paths: ['C:\\server.sock', '\\\\host\\pipe\\vscode-test', '\\\\.\\pipe\\..\\vscode-test', '//./pipe/vscode-test'].map(target => construct(target)),
			opened: await open(path),
		}, {
			paths: [invalidPath, invalidPath, invalidPath, invalidPath],
			opened: 'opened',
		});
	});

	test('carries bytes unchanged with concurrent read, write and drain until EOF in both directions', async () => {
		const received: Buffer[] = [];
		const path = await listen(socket => {
			socket.on('data', (chunk: Buffer) => {
				received.push(chunk);
				socket.write(chunk);
			});
			socket.on('end', () => socket.end());
		});
		const endpoint = store.add(new MissionControlServerEndpoint(path, 'fixture-token_1'));
		const stream = store.add(await endpoint.openStream(CancellationToken.None));
		const payload = [VSBuffer.fromString('handshake'), VSBuffer.wrap(randomBytes(512 * 1024))];
		const expected = VSBuffer.concat(payload);

		const firstRead = stream.read();
		const secondRead = await outcome(stream.read());
		await Promise.all([...payload.map(data => stream.write(data)), stream.drain()]);
		const echoed = [(await firstRead)!];
		for (let bytes = echoed[0].byteLength; bytes < expected.byteLength;) {
			const data = (await stream.read())!;
			echoed.push(data);
			bytes += data.byteLength;
		}
		await stream.end();

		assert.deepStrictEqual({
			connectionToken: endpoint.connectionToken,
			secondRead,
			echoed: VSBuffer.concat(echoed).equals(expected),
			received: VSBuffer.wrap(Buffer.concat(received)).equals(expected),
			eof: await stream.read(),
			afterEnd: await outcome(stream.write(VSBuffer.fromString('late'))),
		}, {
			connectionToken: 'fixture-token_1',
			secondRead: 'VS Code Server stream already has a pending read',
			echoed: true,
			received: true,
			eof: undefined,
			afterEnd: 'VS Code Server stream has ended',
		});
	});

	test('reads peer EOF and reports a later write failure without the socket path', async () => {
		const peerClosed = new DeferredPromise<void>();
		const path = await listen(socket => {
			socket.on('close', () => peerClosed.complete());
			socket.end('bye', () => socket.destroy());
		});
		const endpoint = store.add(new MissionControlServerEndpoint(path, 'fixture-token'));
		const stream = store.add(await endpoint.openStream(CancellationToken.None));
		const data = await outcome(stream.read());
		const eof = await outcome(stream.read());
		await peerClosed.p;
		const write = await outcome(stream.write(VSBuffer.fromString('late')));
		const failed = /^VS Code Server stream failed(?: \([A-Z0-9_]+\))?$/;

		assert.deepStrictEqual({
			data,
			eof,
			write: failed.test(write ?? ''),
			drain: failed.test(await outcome(stream.drain()) ?? ''),
			readAfterFailure: await outcome(stream.read()),
		}, {
			data: 'bye',
			eof: undefined,
			write: true,
			drain: true,
			readAfterFailure: undefined,
		});
	});

	test('disposal settles pending operations, and withdrawal cancels opens and closes streams', async () => {
		const path = await listen(socket => socket.pause());
		const endpoint = store.add(new MissionControlServerEndpoint(path, 'fixture-token'));
		const stream = await endpoint.openStream(CancellationToken.None);
		// Larger than the paused peer's socket buffers, so the write stays pending.
		const pending = [stream.read(), stream.write(VSBuffer.alloc(3 * 1024 * 1024)), stream.drain()].map(outcome);
		const overCapacity = await outcome(stream.write(VSBuffer.alloc(2 * 1024 * 1024)));
		stream.dispose();
		const disposed = await Promise.all([...pending, outcome(stream.read()), outcome(stream.write(VSBuffer.fromString('late')))]);

		const cancellation = new CancellationTokenSource();
		const cancelledOpen = opened(endpoint.openStream(cancellation.token));
		cancellation.cancel();
		cancellation.dispose();
		const withdrawn = await endpoint.openStream(CancellationToken.None);
		const withdrawnRead = outcome(withdrawn.read());
		const pendingOpen = opened(endpoint.openStream(CancellationToken.None));
		endpoint.dispose();

		assert.deepStrictEqual({
			overCapacity,
			disposed,
			cancelledOpen: await cancelledOpen,
			withdrawnRead: await withdrawnRead,
			pendingOpen: await pendingOpen,
			afterWithdrawal: await opened(endpoint.openStream(CancellationToken.None)),
		}, {
			overCapacity: 'VS Code Server stream write capacity exceeded',
			disposed: [undefined, closed, closed, undefined, closed],
			cancelledOpen: 'cancelled',
			withdrawnRead: undefined,
			pendingOpen: 'cancelled',
			afterWithdrawal: 'cancelled',
		});
	});

	test('a supplied server check gates every open and is cancelled when the endpoint is withdrawn', async () => {
		const path = await listen();
		let check: (token: CancellationToken) => Promise<void> = async () => { };
		const endpoint = store.add(new MissionControlServerEndpoint(path, 'fixture-token', token => check(token)));
		const allowed = await opened(endpoint.openStream(CancellationToken.None));
		check = async () => { throw new Error('Unverified server'); };
		const refused = await opened(endpoint.openStream(CancellationToken.None));
		const checking = new DeferredPromise<void>();
		check = token => {
			checking.complete();
			return raceCancellationError(new Promise<void>(() => { }), token);
		};
		const withdrawn = opened(endpoint.openStream(CancellationToken.None));
		await checking.p;
		endpoint.dispose();

		assert.deepStrictEqual({ allowed, refused, withdrawn: await withdrawn }, { allowed: 'opened', refused: 'Unverified server', withdrawn: 'cancelled' });
	});
});
