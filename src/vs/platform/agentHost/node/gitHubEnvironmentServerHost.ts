/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { disposableLongTimeout } from '../../../base/common/async.js';
import { CancellationTokenSource, type CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError, onUnexpectedError } from '../../../base/common/errors.js';
import type { Event } from '../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, toDisposable, type IDisposable } from '../../../base/common/lifecycle.js';
import { autorun, type IObservable } from '../../../base/common/observable.js';
import type { IGitHubEnvironmentServer, IGitHubEnvironmentServerStream } from '../common/agentService.js';
import { AgentHostClientConnectionKind } from '../common/agentHostTelemetry.js';
import { gitHubEnvironmentMaxStreams, gitHubEnvironmentWindowBytes, type GitHubEnvironmentServerFrame, type GitHubEnvironmentStreamFrame } from '../common/gitHubEnvironmentServerProtocol.js';
import { GitHubEnvironmentStreamPool } from '../common/gitHubEnvironmentServerStream.js';
import type { IProtocolTransport } from '../common/state/sessionTransport.js';

/** Concurrent bindings per connection. A client revokes its previous binding before it binds again. */
const maxBindings = 2;

/**
 * A local VS Code Server that the host's owner may reach through their own Mission Control connections. Supplied
 * by the host's composition; withdraw or replace it to revoke every binding made with it.
 */
export interface IGitHubEnvironmentServerGrant {
	/** The Mission Control owner whose authenticated, writable connections may bind. */
	readonly owner: string;
	/** Epoch milliseconds at which bindings made with this grant are revoked. */
	readonly expiresAt: number;
	readonly server: IGitHubEnvironmentServer;
}

/** The connection a {@link GitHubEnvironmentServerHost} serves, supplied by the protocol server handler. */
export interface IGitHubEnvironmentServerLane {
	/** Sends one frame to the client. Throws when the connection can no longer send. */
	send(frame: GitHubEnvironmentServerFrame): void;
	/**
	 * Throws unless this connection may use `grant` now. The returned function throws once that authorization
	 * lapses, for example when the connection's credential expires or another connection of the client replaces it.
	 */
	captureAuthorization(grant: IGitHubEnvironmentServerGrant): () => void;
	/** Fires when authorization may have lapsed without any traffic. */
	readonly onDidChangeAuthorization: Event<void>;
}

/** Whether `transport` is a trusted, writable Mission Control lane of `clientId` authenticated as the grant's owner. */
export function isGitHubEnvironmentServerLane(transport: IProtocolTransport, clientId: string, grant: IGitHubEnvironmentServerGrant): boolean {
	const identity = transport.relayAuthentication;
	return transport.clientConnectionKind === AgentHostClientConnectionKind.MissionControl
		&& transport.relayClientId !== undefined && transport.relayClientId === clientId
		&& transport.relayPassive === false
		&& identity?.authenticated === true && !!identity.owner && identity.owner === grant.owner;
}

/** Whether a grant is unexpired and carries a token that clients accept. */
export function isUsableGitHubEnvironmentServerGrant(grant: IGitHubEnvironmentServerGrant, now = Date.now()): boolean {
	return typeof grant.owner === 'string' && grant.owner.length > 0
		&& Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > now
		&& typeof grant.server?.connectionToken === 'string' && /^[0-9A-Za-z_-]{1,1024}$/.test(grant.server.connectionToken);
}

interface IBindingOwner {
	isCurrent(binding: GitHubEnvironmentServerBinding): boolean;
	/** Returns `false` when the frame could not be sent. */
	send(frame: GitHubEnvironmentServerFrame): boolean;
	revoke(binding: GitHubEnvironmentServerBinding): void;
}

interface IServedStream extends IDisposable {
	readonly store: DisposableStore;
	/** Whether the client was told the stream is ready, after which the stream pool owns its frames. */
	ready: boolean;
}

/** One client binding: its streams, each bridged to its own stream to the granted server. */
class GitHubEnvironmentServerBinding extends Disposable {
	private readonly _pool: GitHubEnvironmentStreamPool;
	private readonly _streams: DisposableMap<number, IServedStream>;
	private _lastStream = 0;

	constructor(
		readonly id: string,
		readonly grant: IGitHubEnvironmentServerGrant,
		private readonly _checkLane: () => void,
		private readonly _owner: IBindingOwner,
	) {
		super();
		// Registered before the streams, so revoking the binding aborts them without a reset for each.
		this._pool = this._register(new GitHubEnvironmentStreamPool(frame => {
			this.authorize();
			if (!this._owner.send({ ...frame, binding: this.id })) {
				throw new Error('Could not send a GitHub Environment server frame');
			}
		}, gitHubEnvironmentWindowBytes));
		this._streams = this._register(new DisposableMap<number, IServedStream>());
		this._register(disposableLongTimeout(() => this._owner.revoke(this), grant.expiresAt - Date.now()));
	}

	/** Throws unless this binding may still use its grant on its connection. */
	authorize(): void {
		if (this._store.isDisposed || !this._owner.isCurrent(this) || Date.now() >= this.grant.expiresAt) {
			throw new CancellationError();
		}
		this._checkLane();
	}

	isAuthorized(): boolean {
		try {
			this.authorize();
			return true;
		} catch {
			return false;
		}
	}

	open(id: number): void {
		if (id <= this._lastStream) {
			// Stream IDs only increase, so a repeated ID could address another stream.
			this._owner.revoke(this);
			return;
		}
		this._lastStream = id;
		if (this._streams.size >= gitHubEnvironmentMaxStreams) {
			this._owner.send({ binding: this.id, kind: 'reset', stream: id });
			return;
		}
		const store = new DisposableStore();
		const stream: IServedStream = { store, ready: false, dispose: () => store.dispose() };
		this._streams.set(id, stream);
		const cts = new CancellationTokenSource();
		store.add(toDisposable(() => cts.dispose(true)));
		this._serve(id, stream, cts.token).catch(onUnexpectedError);
	}

	receive(frame: GitHubEnvironmentStreamFrame): void {
		const stream = this._streams.get(frame.stream);
		if (!stream || stream.store.isDisposed) {
			return;
		}
		if (stream.ready) {
			this._pool.receive(frame);
			if (frame.kind === 'reset') {
				this._streams.deleteAndDispose(frame.stream);
			}
			return;
		}
		// Before `ready`, a client may only cancel its open.
		this._streams.deleteAndDispose(frame.stream);
		if (frame.kind !== 'reset') {
			this._owner.send({ binding: this.id, kind: 'reset', stream: frame.stream });
		}
	}

	private async _serve(id: number, stream: IServedStream, token: CancellationToken): Promise<void> {
		try {
			const endpoint = await this.grant.server.openStream(token);
			if (stream.store.isDisposed) {
				endpoint.dispose();
				return;
			}
			stream.store.add(endpoint);
			this.authorize();
			const relay = stream.store.add(this._pool.openPipelined(id));
			stream.ready = true;
			if (!this._owner.send({ binding: this.id, kind: 'ready', stream: id })) {
				throw new Error('Could not send a GitHub Environment server frame');
			}
			this._check(stream);
			await Promise.all([this._upload(relay, endpoint, stream), this._download(endpoint, relay, stream)]);
			if (!stream.store.isDisposed) {
				this._streams.deleteAndDispose(id);
			}
		} catch {
			this._terminate(id, stream);
		}
	}

	/**
	 * Client to server. Each write drains into the server before the next read returns the client's credit, while the
	 * client keeps up to one window of frames in flight.
	 */
	private async _upload(relay: IGitHubEnvironmentServerStream, endpoint: IGitHubEnvironmentServerStream, stream: IServedStream): Promise<void> {
		while (true) {
			const data = await relay.read();
			this._check(stream);
			if (!data) {
				await endpoint.end();
				this._check(stream);
				return;
			}
			await endpoint.write(data);
			this._check(stream);
			await endpoint.drain();
			this._check(stream);
		}
	}

	/** Server to client. The pipelined stream keeps one window in flight and waits only for its oldest write to drain. */
	private async _download(endpoint: IGitHubEnvironmentServerStream, relay: IGitHubEnvironmentServerStream, stream: IServedStream): Promise<void> {
		while (true) {
			const data = await endpoint.read();
			this._check(stream);
			if (!data) {
				await relay.end();
				this._check(stream);
				return;
			}
			await relay.write(data);
			this._check(stream);
		}
	}

	private _check(stream: IServedStream): void {
		if (stream.store.isDisposed) {
			throw new CancellationError();
		}
		this.authorize();
	}

	private _terminate(id: number, stream: IServedStream): void {
		if (stream.store.isDisposed || this._store.isDisposed) {
			// Already closed by the client, the binding's revocation or the connection.
			return;
		}
		if (!this.isAuthorized()) {
			this._owner.revoke(this);
			return;
		}
		if (stream.ready) {
			// Does nothing when the pool already closed the stream, in which case it told the client.
			this._pool.reset(id);
			this._streams.deleteAndDispose(id);
		} else {
			this._streams.deleteAndDispose(id);
			this._owner.send({ binding: this.id, kind: 'reset', stream: id });
		}
	}
}

/**
 * Serves one connection's bindings to the granted VS Code Server: binds on request, bridges each opened stream to
 * its own server stream, and revokes bindings when the grant is withdrawn or replaced, expires, or the connection's
 * authorization lapses. Disposing it, when the connection closes, closes every server stream without notifying.
 */
export class GitHubEnvironmentServerHost extends Disposable {
	private readonly _bindings = this._register(new DisposableMap<string, GitHubEnvironmentServerBinding>());
	private readonly _owner: IBindingOwner = {
		isCurrent: binding => !this._store.isDisposed && this._bindings.get(binding.id) === binding && this._grant.get() === binding.grant,
		send: frame => this._send(frame),
		revoke: binding => this._revoke(binding),
	};

	constructor(
		private readonly _grant: IObservable<IGitHubEnvironmentServerGrant | undefined>,
		private readonly _lane: IGitHubEnvironmentServerLane,
	) {
		super();
		this._register(autorun(reader => {
			const grant = this._grant.read(reader);
			for (const binding of [...this._bindings.values()]) {
				if (binding.grant !== grant) {
					this._revoke(binding);
				}
			}
		}));
		this._register(this._lane.onDidChangeAuthorization(() => {
			for (const binding of [...this._bindings.values()]) {
				if (!binding.isAuthorized()) {
					this._revoke(binding);
				}
			}
		}));
	}

	receive(frame: GitHubEnvironmentServerFrame): void {
		if (this._store.isDisposed) {
			return;
		}
		if (frame.kind === 'bind') {
			this._bind(frame.binding);
			return;
		}
		const binding = this._bindings.get(frame.binding);
		if (!binding) {
			// Revoked or never bound. A revocation already told the client.
			return;
		}
		switch (frame.kind) {
			case 'revoke':
				this._drop(binding);
				return;
			case 'bound':
			case 'ready':
				this._revoke(binding);
				return;
		}
		if (!binding.isAuthorized()) {
			this._revoke(binding);
			return;
		}
		if (frame.kind === 'open') {
			binding.open(frame.stream);
		} else {
			binding.receive(frame);
		}
	}

	private _bind(id: string): void {
		const existing = this._bindings.get(id);
		if (existing) {
			// A binding is bound once; a repeated request is a client error.
			this._revoke(existing);
			return;
		}
		const grant = this._grant.get();
		let checkLane: (() => void) | undefined;
		if (grant && isUsableGitHubEnvironmentServerGrant(grant) && this._bindings.size < maxBindings) {
			try {
				checkLane = this._lane.captureAuthorization(grant);
			} catch {
				checkLane = undefined;
			}
		}
		if (!grant || !checkLane) {
			this._send({ binding: id, kind: 'revoke' });
			return;
		}
		const binding = new GitHubEnvironmentServerBinding(id, grant, checkLane, this._owner);
		this._bindings.set(id, binding);
		if (!this._send({ binding: id, kind: 'bound', connectionToken: grant.server.connectionToken, expiresAt: grant.expiresAt })) {
			this._drop(binding);
		} else if (!binding.isAuthorized()) {
			this._revoke(binding);
		}
	}

	private _revoke(binding: GitHubEnvironmentServerBinding): void {
		if (this._drop(binding)) {
			this._send({ binding: binding.id, kind: 'revoke' });
		}
	}

	/** Closes a binding's server streams without notifying the client. */
	private _drop(binding: GitHubEnvironmentServerBinding): boolean {
		if (this._bindings.get(binding.id) !== binding) {
			return false;
		}
		this._bindings.deleteAndLeak(binding.id);
		binding.dispose();
		return true;
	}

	private _send(frame: GitHubEnvironmentServerFrame): boolean {
		if (this._store.isDisposed) {
			return false;
		}
		try {
			this._lane.send(frame);
			return true;
		} catch {
			return false;
		}
	}
}
