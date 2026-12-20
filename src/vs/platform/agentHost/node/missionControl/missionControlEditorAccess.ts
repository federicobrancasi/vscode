/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DeferredPromise, disposableTimeout } from '../../../../base/common/async.js';
import { cancelOnDispose } from '../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../base/common/errors.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, observableValue, type IObservable } from '../../../../base/common/observable.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import type { ILogService } from '../../../log/common/log.js';
import { gitHubEnvironmentAccessLifetime } from '../../common/gitHubEnvironmentServerProtocol.js';
import type { IProtocolTransport } from '../../common/state/sessionTransport.js';
import type { IGitHubEnvironmentServerGrant } from '../gitHubEnvironmentServerHost.js';
import type { IMissionControlServerSession, MissionControlServerSupervisor } from './missionControlServerSupervisor.js';

export interface IMissionControlEditorRegistration {
	readonly owner: string;
	readonly environmentId: string;
}

/** Supplied only by a composition that can independently attest the client and protect all server traffic. */
export interface IMissionControlEditorProvider {
	readonly supervisor: Pick<MissionControlServerSupervisor, 'start'>;
	verifiedClient(transport: IProtocolTransport, registration: IMissionControlEditorRegistration): { readonly label: string } | undefined;
}

type MissionControlEditorAccessStatus =
	| { readonly state: 'unavailable' | 'off' }
	| { readonly state: 'armed' | 'starting' | 'active'; readonly expiresAt: number }
	| { readonly state: 'pending'; readonly expiresAt: number; readonly requestId: string; readonly clientLabel: string };

interface ITrial {
	readonly registration: IMissionControlEditorRegistration;
	readonly expiresAt: number;
	readonly store: DisposableStore;
	readonly decision: DeferredPromise<boolean>;
	request?: {
		readonly transport: IProtocolTransport;
		readonly binding: string;
		readonly check: () => void;
		readonly id: string;
		claimed: boolean;
	};
	startup?: Promise<IMissionControlServerSession>;
}

/** One owner approval is scoped to one physical lane, not to a caller-supplied client ID. */
export class MissionControlEditorAccess extends Disposable {
	private readonly _grant = observableValue<IGitHubEnvironmentServerGrant | undefined>(this, undefined);
	readonly grant: IObservable<IGitHubEnvironmentServerGrant | undefined> = this._grant;
	private readonly _changed = this._register(new Emitter<MissionControlEditorAccessStatus>());
	private readonly _lifetime = this._register(new MutableDisposable<DisposableStore>());
	private readonly _serverExit = this._register(new MutableDisposable());
	readonly onDidChange = this._changed.event;
	private _status: MissionControlEditorAccessStatus = { state: 'unavailable' };
	private _trial: ITrial | undefined;
	private _stopping: Promise<void> | undefined;

	constructor(
		private readonly _registration: IObservable<IMissionControlEditorRegistration | undefined>,
		private readonly _provider: IMissionControlEditorProvider | undefined,
		private readonly _log: ILogService,
	) {
		super();
		this._register(autorun(reader => {
			const registration = this._registration.read(reader);
			if (this._trial && registration !== this._trial.registration) {
				this._withdraw();
			} else if (!this._trial) {
				this._idle();
			}
		}));
	}

	private _publish(status: MissionControlEditorAccessStatus): void {
		this._status = status;
		this._changed.fire(status);
	}

	private _idle(): void {
		this._publish({ state: this._provider && this._registration.get() && !this._stopping && !this._serverExit.value && !this._store.isDisposed ? 'off' : 'unavailable' });
	}

	async getStatus(): Promise<MissionControlEditorAccessStatus> {
		return this._status;
	}

	supports(transport: IProtocolTransport): boolean {
		const registration = this._registration.get();
		return !this._store.isDisposed && !!registration && !!this._provider?.verifiedClient(transport, registration);
	}

	async start(): Promise<void> {
		const registration = this._registration.get();
		if (!registration || !this._provider || this._status.state !== 'off' || this._trial || this._stopping || this._store.isDisposed) {
			throw new Error('Temporary editor access is unavailable');
		}
		const store = this._lifetime.value = new DisposableStore();
		const expiresAt = Date.now() + gitHubEnvironmentAccessLifetime;
		this._trial = { registration, expiresAt, store, decision: new DeferredPromise<boolean>() };
		store.add(disposableTimeout(() => this._withdraw(), gitHubEnvironmentAccessLifetime));
		this._publish({ state: 'armed', expiresAt });
	}

	private _current(trial: ITrial): boolean {
		return this._trial === trial && !trial.store.isDisposed && this._registration.get() === trial.registration && Date.now() < trial.expiresAt;
	}

	owns(transport: IProtocolTransport, grant: IGitHubEnvironmentServerGrant): boolean {
		const trial = this._trial;
		return !!trial && this._current(trial) && trial.request?.transport === transport && this.grant.get() === grant && this.supports(transport);
	}

	request(transport: IProtocolTransport, binding: string, check: () => void): Promise<boolean> {
		const trial = this._trial;
		if (!trial || !this._current(trial) || transport.relayAuthentication?.owner !== trial.registration.owner
			|| !transport.relayAuthentication.authenticated || transport.relayPassive !== false) {
			return Promise.resolve(false);
		}
		const client = this._provider?.verifiedClient(transport, trial.registration);
		if (!client?.label.trim()) {
			return Promise.resolve(false);
		}
		if (trial.request) {
			return Promise.resolve(trial.request.transport === transport && this._status.state === 'active');
		}
		const id = generateUuid();
		trial.request = { transport, binding, check, id, claimed: false };
		const withdraw = () => {
			if (this._trial === trial) {
				this._withdraw();
			}
		};
		trial.store.add(transport.onClose(withdraw));
		if (transport.onDidRelayAuthenticationExpire) {
			trial.store.add(transport.onDidRelayAuthenticationExpire(withdraw));
		}
		this._publish({ state: 'pending', expiresAt: trial.expiresAt, requestId: id, clientLabel: client.label });
		return trial.decision.p;
	}

	cancel(transport: IProtocolTransport, binding: string): void {
		const request = this._trial?.request;
		if (request?.transport === transport && request.binding === binding && this._status.state !== 'active') {
			this._withdraw();
		}
	}

	async claim(requestId: string): Promise<boolean> {
		const trial = this._trial;
		if (!trial || !this._current(trial) || trial.request?.id !== requestId || trial.request.claimed || this._status.state !== 'pending') {
			return false;
		}
		trial.request.claimed = true;
		return true;
	}

	async respond(requestId: string, approved: boolean): Promise<void> {
		const trial = this._trial;
		const request = trial?.request;
		if (!trial || !request || request.id !== requestId || !request.claimed || this._status.state !== 'pending') {
			throw new CancellationError();
		}
		if (approved !== true || !this._provider) {
			return this.stop();
		}
		const check = () => {
			if (!this._current(trial) || !this.supports(request.transport)) {
				throw new CancellationError();
			}
			request.check();
		};
		try {
			check();
			const token = cancelOnDispose(trial.store);
			this._publish({ state: 'starting', expiresAt: trial.expiresAt });
			check();
			trial.startup = this._provider.supervisor.start(token);
			const session = await trial.startup;
			// Keep observing the owned process if Stop times out. Never launch a second one on an uncertain exit.
			this._serverExit.value = session.onDidExit(() => {
				this._serverExit.clear();
				if (this._trial === trial) {
					this._withdraw();
				} else {
					this._idle();
				}
			});
			check();
			this._grant.set({ owner: trial.registration.owner, expiresAt: trial.expiresAt, server: session.server }, undefined);
			this._publish({ state: 'active', expiresAt: trial.expiresAt });
			trial.decision.complete(true);
		} catch (error) {
			if (this._trial === trial) {
				await this.stop();
			}
			if (isCancellationError(error)) {
				throw error;
			}
			throw new Error('Could not start the temporary editor server');
		}
	}

	private _withdraw(): void {
		this.stop().catch(() => this._log.error('Failed to stop the temporary editor server'));
	}

	async stop(): Promise<void> {
		const trial = this._trial;
		if (!trial) {
			return this._stopping;
		}
		this._trial = undefined;
		this._stopping = trial.startup?.then(session => session.stop(), () => { /* The startup caller reports this failure. */ });
		this._grant.set(undefined, undefined);
		trial.decision.complete(false);
		this._lifetime.clear();
		this._idle();
		if (this._stopping) {
			try {
				await this._stopping;
				this._serverExit.clear();
			} finally {
				this._stopping = undefined;
				this._idle();
			}
		}
	}

	override dispose(): void {
		this._withdraw();
		super.dispose();
	}
}
