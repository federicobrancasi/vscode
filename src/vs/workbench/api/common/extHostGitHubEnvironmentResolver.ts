/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as vscode from 'vscode';
import { VSBuffer } from '../../../base/common/buffer.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { localize } from '../../../nls.js';
import { MainThreadGitHubEnvironmentResolverShape } from './extHost.protocol.js';

const writeChunkBytes = 512 * 1024;
const maxQueuedBytes = 4 * 1024 * 1024;

export async function resolveGitHubEnvironment(proxy: MainThreadGitHubEnvironmentResolverShape, authority: string, token: CancellationToken): Promise<vscode.ManagedResolvedAuthority> {
	const { resolution, connectionToken } = await proxy.$resolve(authority, token);
	return {
		connectionToken,
		makeConnection: async () => new GitHubEnvironmentStream(proxy, await proxy.$openStream(resolution))
	};
}

class GitHubEnvironmentStream extends Disposable implements vscode.ManagedMessagePassing {
	private readonly _data = this._register(new Emitter<Uint8Array>({
		onDidAddFirstListener: () => {
			this._reading ??= this._read();
		}
	}));
	readonly onDidReceiveMessage = this._data.event;
	private readonly _close = this._register(new Emitter<Error | undefined>());
	readonly onDidClose = this._close.event;
	private readonly _end = this._register(new Emitter<void>());
	readonly onDidEnd = this._end.event;
	private _writes = Promise.resolve();
	private _reading: Promise<void> | undefined;
	private _ending = false;
	private _pendingBytes = 0;
	private _pendingWrites = 0;
	private _largeWritePending = false;

	constructor(
		private readonly _proxy: MainThreadGitHubEnvironmentResolverShape,
		private readonly _id: number,
	) {
		super();
	}

	private async _read(): Promise<void> {
		try {
			while (!this._store.isDisposed && !this._ending) {
				const data = await this._proxy.$read(this._id);
				if (this._store.isDisposed || this._ending) {
					return;
				}
				if (!data) {
					// Managed sockets detach on the first terminal event. PersistentProtocol needs a close to reconnect.
					this._close.fire(undefined);
					this._end.fire();
					this.dispose();
					return;
				}
				this._data.fire(data.buffer);
			}
		} catch (error) {
			if (!this._ending) {
				this._fail(error);
			}
		}
	}

	send(data: Uint8Array): void {
		if (this._ending || this._store.isDisposed) {
			throw new Error(localize('ghenv.streamClosed', "The GitHub Environment connection is closed."));
		}
		if (data.byteLength === 0) {
			return;
		}
		// The protocol can coalesce an entire file into one write. Allow one such write alongside the bounded queue.
		const large = data.byteLength > maxQueuedBytes;
		if (this._pendingWrites >= 1024 || (large ? this._largeWritePending : this._pendingBytes + data.byteLength > maxQueuedBytes)) {
			this._fail(new Error(localize('ghenv.streamFull', "The GitHub Environment connection could not keep up with outgoing data.")));
			return;
		}
		const buffer = VSBuffer.wrap(data).clone();
		if (large) {
			this._largeWritePending = true;
		} else {
			this._pendingBytes += buffer.byteLength;
		}
		this._pendingWrites++;
		this._writes = this._writes.then(async () => {
			for (let offset = 0; offset < buffer.byteLength && !this._store.isDisposed; offset += writeChunkBytes) {
				await this._proxy.$write(this._id, buffer.slice(offset, offset + writeChunkBytes));
			}
			if (large) {
				this._largeWritePending = false;
			} else {
				this._pendingBytes -= buffer.byteLength;
			}
			this._pendingWrites--;
		});
		this._writes.catch(error => this._fail(error));
	}

	async drain(): Promise<void> {
		await this._writes;
		await this._proxy.$drain(this._id);
	}

	end(): void {
		if (this._ending || this._store.isDisposed) {
			return;
		}
		this._ending = true;
		void this._finish();
	}

	private async _finish(): Promise<void> {
		try {
			await this._writes;
			await this._proxy.$end(this._id);
			super.dispose();
		} catch (error) {
			this._fail(error);
		}
	}

	private _fail(error: Error): void {
		if (!this._store.isDisposed) {
			this._close.fire(error);
			this.dispose();
		}
	}

	override dispose(): void {
		if (!this._store.isDisposed) {
			this._proxy.$close(this._id);
		}
		super.dispose();
	}
}
