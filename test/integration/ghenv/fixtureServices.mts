/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// This module is built only into a disposable test app. The two service imports of
// the resolver customer point here; every other consumer keeps its normal services.
import { raceCancellationError } from '../../../src/vs/base/common/async.js';
import type { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { CancellationError } from '../../../src/vs/base/common/errors.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { Disposable, MutableDisposable } from '../../../src/vs/base/common/lifecycle.js';
import { constObservable, observableValue } from '../../../src/vs/base/common/observable.js';
import { isWeb } from '../../../src/vs/base/common/platform.js';
import { AgentHostProtocolClient } from '../../../src/vs/platform/agentHost/browser/agentHostProtocolClient.js';
import { WebPubSubRelayTransport, type IWebSocketLike, type IWebPubSubRelayTransportOptions } from '../../../src/vs/platform/agentHost/browser/webPubSubRelayTransport.js';
import type { AuthenticateParams } from '../../../src/vs/platform/agentHost/common/agent.js';
import { AgentHostClientConnectionKind } from '../../../src/vs/platform/agentHost/common/agentHostTelemetry.js';
import { cloudSandboxAddress } from '../../../src/vs/platform/agentHost/common/cloudSandboxAgentHost.js';
import { createDecorator, IInstantiationService } from '../../../src/vs/platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../src/vs/platform/instantiation/common/extensions.js';
import { IMainProcessService } from '../../../src/vs/platform/ipc/common/mainProcessService.js';

const id = 'env_fixture';
const address = cloudSandboxAddress(id);
const host = { id, kind: 'user-local', status: 'online', name: 'Local server fixture' };

interface IFixtureChannel {
	call<T>(command: string, arg?: string): Promise<T>;
}

function testSocket(channel: IFixtureChannel): IWebSocketLike {
	let closed = false;
	const fail = () => {
		if (!closed) {
			closed = true;
			socket.onclose?.({ code: 1006, reason: 'Test service disconnected' });
		}
	};
	const socket: IWebSocketLike = {
		onopen: null, onmessage: null, onclose: null, onerror: null,
		send(data) {
			channel.call('send', data).catch(fail);
		},
		close() {
			if (!closed) {
				closed = true;
				void channel.call('close');
			}
		}
	};
	const receive = async () => {
		while (!closed) {
			const batch = await channel.call<string[] | undefined>('receive');
			if (!batch) {
				fail();
				return;
			}
			for (const data of batch) {
				if (!closed) {
					socket.onmessage?.({ data });
				}
			}
		}
	};
	receive().catch(fail);
	return socket;
}

abstract class FixtureServices extends Disposable {
	declare readonly _serviceBrand: undefined;
	abstract readonly channel: IFixtureChannel;
	private readonly protocol = this._register(new MutableDisposable<AgentHostProtocolClient>());
	private connecting: Promise<void> | undefined;
	constructor(@IInstantiationService private readonly instantiationService: IInstantiationService) {
		super();
	}
	enabled = true;
	accountKey = 'fixture';
	hosts = constObservable([host]);
	ownEnvironmentId = constObservable(undefined);
	discoveredOnlineHostIds = observableValue(this, new Set<string>());
	onDidChangeConnections = Event.None;

	async initialize() { }
	async refresh() {
		this.discoveredOnlineHostIds.set(new Set([id]), undefined);
	}
	async connect(selected: string, token: CancellationToken) {
		if (selected !== id) {
			throw new Error('Unexpected fixture target');
		}
		if (token.isCancellationRequested) {
			throw new CancellationError();
		}
		// The simulated relay is single-use: resolutions share one attempt, and a cancelled one stops waiting for it.
		this.connecting ??= this.open();
		await raceCancellationError(this.connecting, token);
	}
	private async open() {
		const { authentication, ...options } = await this.channel.call<IWebPubSubRelayTransportOptions & { authentication: AuthenticateParams }>('bootstrap');
		const transport = this.instantiationService.createInstance(WebPubSubRelayTransport, {
			...options, clientConnectionKind: AgentHostClientConnectionKind.MissionControl,
			webSocketFactory: () => testSocket(this.channel)
		});
		const client = this.protocol.value = this.instantiationService.createInstance(AgentHostProtocolClient, address, transport, {
			clientId: options.clientId, resolveInitialAuthentication: async () => authentication, trustedEditorTransport: transport
		});
		try {
			await client.connect();
		} catch (error) {
			this.protocol.clear();
			throw error;
		}
	}
	getEntryByAddress(key: string) {
		if (key === address) {
			return { name: host.name, connection: { type: 'cloudSandbox', address, environmentId: id, environmentKind: host.kind } };
		}
		return undefined;
	}
	getConnection(key: string) {
		return key === address ? this.protocol.value : undefined;
	}
}

class DesktopFixture extends FixtureServices {
	readonly channel: IFixtureChannel;
	constructor(@IMainProcessService main: IMainProcessService, @IInstantiationService instantiationService: IInstantiationService) {
		super(instantiationService);
		this.channel = main.getChannel('ghenv-fixture');
	}
}

class BrowserFixture extends FixtureServices {
	readonly channel: IFixtureChannel = {
		async call<T>(command: string, arg?: string): Promise<T> {
			const binding = (window as Window & { ghenvFixture?: (name: string, arg?: string) => Promise<unknown> }).ghenvFixture;
			if (!binding) {
				throw new Error('No browser fixture');
			}
			return await binding(command, arg) as T;
		}
	};
}

const fixture = createDecorator<FixtureServices>('gitHubEnvironmentTestServices');
if (isWeb) {
	registerSingleton(fixture, BrowserFixture, InstantiationType.Delayed);
} else {
	registerSingleton(fixture, DesktopFixture, InstantiationType.Delayed);
}
export { fixture as IMissionControlEnvironmentService, fixture as IRemoteAgentHostService };
