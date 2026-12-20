/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DeferredPromise, disposableLongTimeout, disposableTimeout } from '../../../base/common/async.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Disposable, toDisposable } from '../../../base/common/lifecycle.js';
import { observableValue } from '../../../base/common/observable.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { localize } from '../../../nls.js';
import type { IGitHubEnvironmentServer, IGitHubEnvironmentServerStream } from '../common/agentService.js';
import { gitHubEnvironmentAccessLifetime, gitHubEnvironmentMaxStreams, readGitHubEnvironmentServerFrame, type GitHubEnvironmentServerFrame } from '../common/gitHubEnvironmentServerProtocol.js';
import { GitHubEnvironmentStreamPool } from '../common/gitHubEnvironmentServerStream.js';

/** One resolution on one authenticated lane. Never carry a binding across a transport reconnect. */
export class GitHubEnvironmentServerClient extends Disposable {
	private readonly _id = generateUuid();
	private readonly _bound = new DeferredPromise<void>();
	private readonly _pending = new Map<number, DeferredPromise<IGitHubEnvironmentServerStream>>();
	private readonly _pool = this._register(new GitHubEnvironmentStreamPool(frame => this._send({ ...frame, binding: this._id })));
	private _nextStream = 0;
	private _expiresAt = 0;
	private _notify = false;
	readonly server = observableValue<IGitHubEnvironmentServer | undefined>(this, undefined);

	constructor(private readonly _send: (frame: GitHubEnvironmentServerFrame) => void) {
		super();
	}

	async bind(lifetime: CancellationToken): Promise<void> {
		if (lifetime.isCancellationRequested || this._store.isDisposed) {
			throw new CancellationError();
		}
		this._register(toDisposable(() => {
			this.server.set(undefined, undefined);
			const error = new Error(localize('ghenv.unavailable', "GitHub Environment server access is no longer available."));
			this._bound.error(error);
			for (const pending of this._pending.values()) {
				pending.error(error);
			}
			this._pending.clear();
			if (this._notify) {
				this._send({ binding: this._id, kind: 'revoke' });
			}
		}));
		this._register(lifetime.onCancellationRequested(() => this.dispose()));
		// Binding includes the owner's decision and server startup, not just opening a socket.
		const timeout = disposableTimeout(() => this.dispose(), gitHubEnvironmentAccessLifetime);
		this._notify = true;
		try {
			this._send({ binding: this._id, kind: 'bind' });
		} catch (error) {
			this._notify = false;
			this._bound.error(error);
		}
		try {
			await this._bound.p;
		} finally {
			timeout.dispose();
		}
	}

	private async _open(token: CancellationToken): Promise<IGitHubEnvironmentServerStream> {
		if (this._store.isDisposed || token.isCancellationRequested || Date.now() >= this._expiresAt) {
			throw new CancellationError();
		}
		if (this._pending.size >= gitHubEnvironmentMaxStreams) {
			throw new Error(localize('ghenv.busy', "Too many pending GitHub Environment connections."));
		}
		const stream = ++this._nextStream;
		const pending = new DeferredPromise<IGitHubEnvironmentServerStream>();
		this._pending.set(stream, pending);
		const abort = (error: Error) => {
			if (this._pending.delete(stream)) {
				pending.error(error);
				this._send({ binding: this._id, kind: 'reset', stream });
			}
		};
		const cancel = token.onCancellationRequested(() => abort(new CancellationError()));
		const timer = disposableTimeout(() => abort(new Error(localize('ghenv.openTimeout', "The GitHub Environment server did not respond."))), 30_000);
		try {
			this._send({ binding: this._id, kind: 'open', stream });
			const connection = await pending.p;
			if (token.isCancellationRequested || this._store.isDisposed) {
				connection.dispose();
				throw new CancellationError();
			}
			return connection;
		} finally {
			timer.dispose();
			cancel.dispose();
			this._pending.delete(stream);
		}
	}

	receive(value: unknown): void {
		const frame = readGitHubEnvironmentServerFrame(value);
		if (this._store.isDisposed || frame && frame.binding !== this._id) {
			return;
		}
		if (frame?.kind === 'revoke') {
			this.close();
			return;
		}
		if (frame?.kind === 'bound' && !this._bound.isSettled && frame.expiresAt > Date.now()) {
			this._expiresAt = frame.expiresAt;
			this._register(disposableLongTimeout(() => this.dispose(), frame.expiresAt - Date.now()));
			this.server.set({ connectionToken: frame.connectionToken, openStream: token => this._open(token) }, undefined);
			this._bound.complete();
			return;
		}
		if (!frame || frame.kind === 'bind' || frame.kind === 'bound' || !this._bound.isResolved || Date.now() >= this._expiresAt) {
			this.dispose();
			return;
		}
		const pending = this._pending.get(frame.stream);
		if (pending) {
			this._pending.delete(frame.stream);
			if (frame.kind === 'ready') {
				try {
					pending.complete(this._pool.open(frame.stream));
					return;
				} catch (error) {
					pending.error(error);
				}
			} else {
				pending.error(new Error(localize('ghenv.refused', "The GitHub Environment server refused the connection.")));
			}
		} else if (this._pool.has(frame.stream)) {
			if (frame.kind === 'ready' || frame.kind === 'open') {
				this._pool.reset(frame.stream);
			} else {
				this._pool.receive(frame);
			}
			return;
		}
		if (frame.kind !== 'reset') {
			this._send({ binding: this._id, kind: 'reset', stream: frame.stream });
		}
	}

	close(): void {
		this._notify = false;
		this.dispose();
	}
}
