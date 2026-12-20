/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../base/common/async.js';
import { decodeHex, encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import { cancelOnDispose, CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Disposable, DisposableMap, DisposableStore, MutableDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { derived, observableSignalFromEvent, runOnChange } from '../../../base/common/observable.js';
import { isWeb } from '../../../base/common/platform.js';
import { localize } from '../../../nls.js';
import { IGitHubEnvironmentServer, IGitHubEnvironmentServerStream } from '../../../platform/agentHost/common/agentService.js';
import { cloudSandboxAddress } from '../../../platform/agentHost/common/cloudSandboxAgentHost.js';
import { isGitHubEnvironmentServerToken } from '../../../platform/agentHost/common/gitHubEnvironmentServerProtocol.js';
import { IMissionControlEnvironmentService } from '../../../platform/agentHost/common/missionControlEnvironment.js';
import { IRemoteAgentHostService } from '../../../platform/agentHost/common/remoteAgentHostService.js';
import { IWorkbenchEnvironmentService } from '../../services/environment/common/environmentService.js';
import { IExtHostContext, extHostNamedCustomer } from '../../services/extensions/common/extHostCustomers.js';
import { ExtensionHostKind } from '../../services/extensions/common/extensionHostKind.js';
import { IGitHubEnvironmentResolutionDto, MainContext, MainThreadGitHubEnvironmentResolverShape } from '../common/extHost.protocol.js';
import { resolveGitHubEnvironmentConnection } from './gitHubEnvironmentResolver.js';

function environmentIdFromAuthority(authority: string): string {
	const encoded = /^ghenv\+(?<id>(?:[0-9a-f]{2})+)$/.exec(authority)?.groups?.id;
	if (encoded) {
		const id = decodeHex(encoded).toString();
		if (id.trim() && encodeHex(VSBuffer.fromString(id)) === encoded) {
			return id;
		}
	}
	throw new Error(localize('ghenv.invalidAuthority', "Invalid GitHub Environment authority."));
}

@extHostNamedCustomer(MainContext.MainThreadGitHubEnvironmentResolver)
export class MainThreadGitHubEnvironmentResolver extends Disposable implements MainThreadGitHubEnvironmentResolverShape {
	protected readonly _isWeb = isWeb;
	private readonly _resolution = this._register(new MutableDisposable<DisposableStore>());
	private readonly _streams = this._register(new DisposableMap<number, IGitHubEnvironmentServerStream>());
	private _generation = 0;
	private _nextStream = 0;
	private _open: (() => Promise<number>) | undefined;

	constructor(
		private readonly _context: IExtHostContext,
		@IWorkbenchEnvironmentService private readonly _window: IWorkbenchEnvironmentService,
		@IMissionControlEnvironmentService private readonly _environments: IMissionControlEnvironmentService,
		@IRemoteAgentHostService private readonly _hosts: IRemoteAgentHostService,
	) {
		super();
	}

	async $resolve(authority: string, token: CancellationToken): Promise<IGitHubEnvironmentResolutionDto> {
		const resolverHost = this._isWeb ? ExtensionHostKind.LocalWebWorker : ExtensionHostKind.LocalProcess;
		if (this._context.extensionHostKind !== resolverHost || !this._window.isExtensionDevelopment || this._window.remoteAuthority !== authority) {
			throw new Error(localize('ghenv.localOnly', "Only the local development resolver can open the current GitHub Environment."));
		}
		const id = environmentIdFromAuthority(authority);
		if (token.isCancellationRequested || this._store.isDisposed) {
			throw new CancellationError();
		}
		const generation = ++this._generation;
		const store = this._resolution.value = new DisposableStore();
		const lifetime = cancelOnDispose(store);
		const cancelled = store.add(token.onCancellationRequested(() => store.dispose()));
		try {
			const { connection, account } = await resolveGitHubEnvironmentConnection(id, this._environments, this._hosts, lifetime);
			CancellationToken.throwIfCanceled(lifetime);

			// The owner may take time to approve. Losing admission must cancel even a pending request.
			const address = cloudSandboxAddress(id);
			const isCurrent = () => this._environments.enabled && this._environments.accountKey === account && this._hosts.getConnection(address) === connection;
			const changed = observableSignalFromEvent(this, this._hosts.onDidChangeConnections);
			const admitted = derived(this, reader => {
				changed.read(reader);
				return isCurrent() && this._environments.ownEnvironmentId.read(reader) !== id
					&& this._environments.discoveredOnlineHostIds.read(reader).has(id) && connection.connectionAvailable?.read(reader) !== false;
			});
			store.add(runOnChange(admitted, () => store.dispose()));
			if (!admitted.get()) {
				throw new CancellationError();
			}

			const capability = connection.acquireGitHubEnvironmentServer && await raceCancellationError(connection.acquireGitHubEnvironmentServer(lifetime), lifetime);
			CancellationToken.throwIfCanceled(lifetime);
			if (!isCurrent()) {
				throw new CancellationError();
			}
			const server = capability?.get();
			if (!capability || !server) {
				throw new Error(localize('ghenv.unsupported', "This GitHub Environment does not offer VS Code Server access."));
			}
			const { connectionToken } = server;
			if (!isGitHubEnvironmentServerToken(connectionToken)) {
				throw new Error(localize('ghenv.invalidServerToken', "This GitHub Environment did not provide valid VS Code Server authentication."));
			}
			store.add(runOnChange(capability, () => store.dispose()));
			store.add(toDisposable(() => {
				this._open = undefined;
				this._streams.clearAndDisposeAll();
			}));
			this._open = () => raceCancellationError(this._openStream(server, lifetime, isCurrent), lifetime);
			return { resolution: generation, connectionToken };
		} catch (error) {
			store.dispose();
			throw error;
		} finally {
			cancelled.dispose();
		}
	}

	async $openStream(resolution: number): Promise<number> {
		if (!this._open || resolution !== this._generation) {
			throw new CancellationError();
		}
		return this._open();
	}

	private async _openStream(server: IGitHubEnvironmentServer, lifetime: CancellationToken, isCurrent: () => boolean): Promise<number> {
		if (lifetime.isCancellationRequested || !isCurrent()) {
			throw new CancellationError();
		}
		const stream = await server.openStream(lifetime);
		if (lifetime.isCancellationRequested || !isCurrent()) {
			stream.dispose();
			throw new CancellationError();
		}
		const id = ++this._nextStream;
		this._streams.set(id, stream);
		return id;
	}

	private _get(id: number): IGitHubEnvironmentServerStream {
		const stream = this._streams.get(id);
		if (!stream) {
			throw new Error(localize('ghenv.closed', "The GitHub Environment connection is closed."));
		}
		return stream;
	}

	async $read(id: number): Promise<VSBuffer | undefined> {
		const stream = this._get(id);
		const data = await stream.read();
		return this._streams.get(id) === stream ? data : undefined;
	}

	$write(id: number, data: VSBuffer): Promise<void> {
		return this._get(id).write(data);
	}

	$drain(id: number): Promise<void> {
		return this._get(id).drain();
	}

	async $end(id: number): Promise<void> {
		try {
			await this._get(id).end();
		} finally {
			this.$close(id);
		}
	}

	$close(id: number): void {
		this._streams.deleteAndDispose(id);
	}
}
