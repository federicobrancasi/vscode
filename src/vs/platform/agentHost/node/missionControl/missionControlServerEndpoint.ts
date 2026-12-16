/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { promises as fs } from 'fs';
import { createConnection, type Socket } from 'net';
import { DeferredPromise } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, cancelOnDispose } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { Disposable, DisposableSet, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { dirname, isAbsolute, normalize } from '../../../../base/common/path.js';
import type { IGitHubEnvironmentServer, IGitHubEnvironmentServerStream } from '../../common/agentService.js';

/** The VS Code Server's own connection token format. */
const connectionTokenPattern = /^[0-9A-Za-z_-]+$/;
/** A pipe on the local machine only, never `\\server\pipe\...`. */
const localPipePattern = /^\\\\\.\\pipe\\[\w.-]+$/;
const maxPendingWriteBytes = 4 * 1024 * 1024;

function isLocalServerPath(path: string): boolean {
	if (process.platform === 'win32') {
		return localPipePattern.test(path) && !path.includes('..');
	}
	return isAbsolute(path) && normalize(path) === path && !path.includes('\0') && dirname(path) !== path;
}

/** Node error messages can include the socket path, so keep only the error code. */
function toSafeError(message: string, error: unknown): Error {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return new Error(typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `${message} (${code})` : message);
}

/**
 * A host-owned, pre-provisioned VS Code Server reached over a private local UNIX socket
 * or a local Windows named pipe. Streams carry bytes unchanged, so every connection still
 * authenticates with the server's own connection token. Disposal withdraws the endpoint,
 * cancelling pending opens and closing open streams.
 */
export class MissionControlServerEndpoint extends Disposable implements IGitHubEnvironmentServer {
	readonly connectionToken: string;
	private readonly _lifetime = cancelOnDispose(this._store);
	private readonly _streams = this._register(new DisposableSet<MissionControlServerStream>());

	/**
	 * @param socketPath A socket in a directory that only the current user can access, or `\\.\pipe\<name>` on Windows.
	 * @param connectionToken The server's `--connection-token` value.
	 */
	constructor(private readonly _socketPath: string, connectionToken: string) {
		if (typeof _socketPath !== 'string' || !isLocalServerPath(_socketPath)) {
			throw new Error('Expected a private local VS Code Server socket or named pipe');
		}
		if (typeof connectionToken !== 'string' || !connectionTokenPattern.test(connectionToken)) {
			throw new Error('Invalid VS Code Server connection token');
		}
		super();
		this.connectionToken = connectionToken;
	}

	async openStream(token: CancellationToken): Promise<IGitHubEnvironmentServerStream> {
		this._throwIfCancelled(token);
		if (process.platform !== 'win32') {
			await this._verifyPrivateSocket();
			this._throwIfCancelled(token);
		}
		return this._connect(token);
	}

	private _throwIfCancelled(token: CancellationToken): void {
		if (token.isCancellationRequested || this._lifetime.isCancellationRequested) {
			throw new CancellationError();
		}
	}

	/** Checked before every connection, as the server can restart and recreate its socket. */
	private async _verifyPrivateSocket(): Promise<void> {
		const [directory, entry] = await Promise.all([fs.lstat(dirname(this._socketPath)), fs.lstat(this._socketPath)]).catch(error => {
			throw toSafeError('Unable to find the VS Code Server socket', error);
		});
		const uid = process.getuid?.();
		if (uid === undefined || !directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 || !entry.isSocket() || entry.uid !== uid) {
			throw new Error('The VS Code Server socket is not private to the current user');
		}
	}

	private _connect(token: CancellationToken): Promise<MissionControlServerStream> {
		return new Promise((resolve, reject) => {
			let socket: Socket;
			try {
				socket = createConnection({ path: this._socketPath, allowHalfOpen: true });
			} catch (error) {
				reject(toSafeError('Unable to connect to the VS Code Server', error));
				return;
			}
			const pending = new DisposableStore();
			const settle = (error: Error | undefined) => {
				pending.dispose();
				if (error) {
					socket.destroy();
					reject(error);
					return;
				}
				// Attach the stream's listeners before any later socket event.
				const stream = new MissionControlServerStream(socket, closed => this._streams.deleteAndLeak(closed));
				this._streams.add(stream);
				resolve(stream);
			};
			const onConnect = () => settle(undefined);
			const onError = (error: Error) => settle(toSafeError('Unable to connect to the VS Code Server', error));
			const onClose = () => settle(new Error('The VS Code Server closed while connecting'));
			socket.once('connect', onConnect);
			socket.once('error', onError);
			socket.once('close', onClose);
			pending.add(toDisposable(() => {
				socket.off('connect', onConnect);
				socket.off('error', onError);
				socket.off('close', onClose);
			}));
			pending.add(token.onCancellationRequested(() => settle(new CancellationError())));
			pending.add(this._lifetime.onCancellationRequested(() => settle(new CancellationError())));
		});
	}
}

interface IPendingOperation {
	readonly settled: DeferredPromise<void>;
	readonly bytes: number;
}

/** A pull stream over one server socket. Local disposal reads as EOF and fails unfinished writes. */
class MissionControlServerStream extends Disposable implements IGitHubEnvironmentServerStream {
	private readonly _operations = new Set<IPendingOperation>();
	private _last: DeferredPromise<void> | undefined;
	private _reader: DeferredPromise<VSBuffer | undefined> | undefined;
	private _pendingWriteBytes = 0;
	private _readEnded = false;
	private _ending: Promise<void> | undefined;
	private _failure: Error | undefined;

	constructor(
		private readonly _socket: Socket,
		private readonly _onDidDispose: (stream: MissionControlServerStream) => void,
	) {
		super();
		_socket.on('readable', () => this._settleReader());
		_socket.on('end', () => {
			this._readEnded = true;
			this._settleReader();
		});
		_socket.on('error', error => this._fail(toSafeError('VS Code Server stream failed', error)));
		_socket.on('close', () => {
			if (!_socket.readableEnded || !_socket.writableFinished) {
				this._fail(new Error('VS Code Server stream closed'));
			}
		});
	}

	read(): Promise<VSBuffer | undefined> {
		if (this._reader) {
			return Promise.reject(new Error('VS Code Server stream already has a pending read'));
		}
		try {
			const data = this._poll();
			if (data !== null) {
				return Promise.resolve(data);
			}
		} catch (error) {
			return Promise.reject(error);
		}
		this._reader = new DeferredPromise<VSBuffer | undefined>();
		return this._reader.p;
	}

	write(data: VSBuffer): Promise<void> {
		const error = this._closedError() ?? (this._ending ? new Error('VS Code Server stream has ended') : undefined);
		if (error) {
			return Promise.reject(error);
		}
		if (this._pendingWriteBytes + data.byteLength > maxPendingWriteBytes) {
			return Promise.reject(new Error('VS Code Server stream write capacity exceeded'));
		}
		return this._start(data.byteLength, done => this._socket.write(data.buffer, done));
	}

	async drain(): Promise<void> {
		const error = this._closedError();
		if (error) {
			throw error;
		}
		// Socket writes complete in order, so the last one covers all earlier writes.
		await this._last?.p;
	}

	end(): Promise<void> {
		const error = this._closedError();
		if (error) {
			return Promise.reject(error);
		}
		this._ending ??= this._start(0, done => this._socket.end(done));
		return this._ending;
	}

	/** Returns data, `undefined` at EOF, or `null` when nothing is buffered yet. */
	private _poll(): VSBuffer | undefined | null {
		if (this._store.isDisposed || this._readEnded) {
			return undefined;
		}
		if (this._failure) {
			throw this._failure;
		}
		const chunk: Buffer | null = this._socket.read();
		return chunk ? VSBuffer.wrap(chunk) : null;
	}

	private _settleReader(): void {
		const reader = this._reader;
		if (!reader) {
			return;
		}
		let data: VSBuffer | undefined | null;
		try {
			data = this._poll();
		} catch (error) {
			this._reader = undefined;
			reader.error(error);
			return;
		}
		if (data !== null) {
			this._reader = undefined;
			reader.complete(data);
		}
	}

	private _start(bytes: number, begin: (done: (error?: Error | null) => void) => void): Promise<void> {
		const operation: IPendingOperation = { settled: new DeferredPromise<void>(), bytes };
		this._operations.add(operation);
		this._pendingWriteBytes += bytes;
		this._last = operation.settled;
		begin(error => error ? this._fail(toSafeError('VS Code Server stream failed', error)) : this._finish(operation));
		return operation.settled.p;
	}

	private _finish(operation: IPendingOperation, error?: Error): void {
		// Node may still report success for a write that this stream already failed.
		if (this._operations.delete(operation)) {
			this._pendingWriteBytes -= operation.bytes;
			if (error) {
				operation.settled.error(error);
			} else {
				operation.settled.complete();
			}
		}
	}

	private _closedError(): Error | undefined {
		return this._store.isDisposed ? new Error('VS Code Server stream closed') : this._failure;
	}

	private _fail(error: Error): void {
		if (this._failure || this._store.isDisposed) {
			return;
		}
		this._failure = error;
		this._settleReader();
		for (const operation of [...this._operations]) {
			this._finish(operation, error);
		}
		this._socket.destroy();
	}

	override dispose(): void {
		if (this._store.isDisposed) {
			return;
		}
		super.dispose();
		this._settleReader();
		const error = new Error('VS Code Server stream closed');
		for (const operation of [...this._operations]) {
			this._finish(operation, error);
		}
		this._socket.destroy();
		this._onDidDispose(this);
	}
}
