/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { disposableLongTimeout } from '../../../base/common/async.js';
import { cancelOnDispose } from '../../../base/common/cancellation.js';
import { CancellationError, onUnexpectedError } from '../../../base/common/errors.js';
import { Event } from '../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore } from '../../../base/common/lifecycle.js';
import type { IObservable } from '../../../base/common/observable.js';
import type { IGitHubEnvironmentServer, IGitHubEnvironmentServerStream } from '../common/agentService.js';
import { AgentHostClientConnectionKind } from '../common/agentHostTelemetry.js';
import { gitHubEnvironmentMaxStreams, isGitHubEnvironmentServerToken, type GitHubEnvironmentServerFrame, type GitHubEnvironmentStreamFrame } from '../common/gitHubEnvironmentServerProtocol.js';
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

/** Whether `transport` is a writable Mission Control lane of `clientId` authenticated as the expected owner. */
export function isAuthenticatedMissionControlLane(transport: IProtocolTransport, clientId: string, owner: string): boolean {
	const identity = transport.relayAuthentication;
	return transport.clientConnectionKind === AgentHostClientConnectionKind.MissionControl
		&& transport.relayClientId !== undefined && transport.relayClientId === clientId
		&& transport.relayPassive === false
		&& identity?.authenticated === true && !!identity.owner && identity.owner === owner;
}

function isUsableGrant(grant: IGitHubEnvironmentServerGrant): boolean {
	return typeof grant.owner === 'string' && grant.owner.length > 0
		&& Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now()
		&& isGitHubEnvironmentServerToken(grant.server?.connectionToken);
}

class Binding extends DisposableStore {
	readonly pool: GitHubEnvironmentStreamPool;
	readonly streams: DisposableMap<number, DisposableStore>;
	lastStream = 0;

	constructor(
		readonly id: string,
		readonly grant: IGitHubEnvironmentServerGrant,
		readonly checkLane: () => void,
		send: (frame: GitHubEnvironmentStreamFrame) => void,
	) {
		super();
		// Stop the pool first so revocation doesn't send a reset for every socket.
		this.pool = this.add(new GitHubEnvironmentStreamPool(send));
		this.streams = this.add(new DisposableMap<number, DisposableStore>());
	}
}

/** Owns the bindings and server sockets for one physical Mission Control connection. */
export class GitHubEnvironmentServerHost extends Disposable {
	private readonly _bindings = this._register(new DisposableMap<string, Binding>());

	constructor(
		private readonly _grant: IObservable<IGitHubEnvironmentServerGrant | undefined>,
		private readonly _lane: IGitHubEnvironmentServerLane,
	) {
		super();
		this._register(Event.any(Event.fromObservableLight(this._grant), this._lane.onDidChangeAuthorization)(() => {
			for (const binding of [...this._bindings.values()]) {
				if (!this._authorized(binding)) {
					this._revoke(binding);
				}
			}
		}));
	}

	private _authorized(binding: Binding): boolean {
		if (this._store.isDisposed || binding.isDisposed || this._bindings.get(binding.id) !== binding
			|| this._grant.get() !== binding.grant || Date.now() >= binding.grant.expiresAt) {
			return false;
		}
		try {
			binding.checkLane();
			return true;
		} catch {
			return false;
		}
	}

	private _open(binding: Binding, id: number): void {
		if (id <= binding.lastStream) {
			this._revoke(binding);
			return;
		}
		binding.lastStream = id;
		if (binding.streams.size >= gitHubEnvironmentMaxStreams) {
			this._send({ binding: binding.id, kind: 'reset', stream: id });
			return;
		}
		const store = new DisposableStore();
		binding.streams.set(id, store);
		this._serve(binding, id, store).catch(onUnexpectedError);
	}

	private async _serve(binding: Binding, id: number, store: DisposableStore): Promise<void> {
		const check = () => {
			if (store.isDisposed || !this._authorized(binding)) {
				throw new CancellationError();
			}
		};
		let relay: IGitHubEnvironmentServerStream | undefined;
		try {
			const endpoint = await binding.grant.server.openStream(cancelOnDispose(store));
			if (store.isDisposed) {
				endpoint.dispose();
				return;
			}
			store.add(endpoint);
			check();
			relay = store.add(binding.pool.open(id));
			if (!this._send({ binding: binding.id, kind: 'ready', stream: id })) {
				return;
			}
			const pipe = async (from: IGitHubEnvironmentServerStream, to: IGitHubEnvironmentServerStream) => {
				while (true) {
					check();
					const data = await from.read();
					check();
					if (!data) {
						await to.end();
						check();
						return;
					}
					await to.write(data);
					// Only drain the socket before returning credit; the relay pipelines its writes.
					if (to === endpoint) {
						check();
						await to.drain();
					}
				}
			};
			await Promise.all([pipe(relay, endpoint), pipe(endpoint, relay)]);
		} catch {
			if (!store.isDisposed) {
				if (!this._authorized(binding)) {
					this._revoke(binding);
				} else if (!relay) {
					this._send({ binding: binding.id, kind: 'reset', stream: id });
				}
			}
		} finally {
			binding.streams.deleteAndDispose(id);
		}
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
		if (!this._authorized(binding)) {
			this._revoke(binding);
			return;
		}
		if (frame.kind === 'open') {
			this._open(binding, frame.stream);
		} else if (binding.pool.has(frame.stream)) {
			if (!binding.pool.receive(frame)) {
				binding.streams.deleteAndDispose(frame.stream);
			}
		} else if (binding.streams.has(frame.stream)) {
			// Before ready only a cancellation is valid.
			binding.streams.deleteAndDispose(frame.stream);
			if (frame.kind !== 'reset') {
				this._send({ binding: binding.id, kind: 'reset', stream: frame.stream });
			}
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
		if (grant && isUsableGrant(grant) && this._bindings.size < maxBindings) {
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
		const binding: Binding = new Binding(id, grant, checkLane, frame => {
			if (!this._authorized(binding) || !this._send({ ...frame, binding: id })) {
				throw new Error('Could not send a GitHub Environment server frame');
			}
		});
		this._bindings.set(id, binding);
		binding.add(disposableLongTimeout(() => this._revoke(binding), grant.expiresAt - Date.now()));
		if (!this._send({ binding: id, kind: 'bound', connectionToken: grant.server.connectionToken, expiresAt: grant.expiresAt })) {
			this._drop(binding);
		} else if (!this._authorized(binding)) {
			this._revoke(binding);
		}
	}

	private _revoke(binding: Binding): void {
		if (this._drop(binding)) {
			this._send({ binding: binding.id, kind: 'revoke' });
		}
	}

	/** Closes a binding's server streams without notifying the client. */
	private _drop(binding: Binding): boolean {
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
