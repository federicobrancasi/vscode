/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// This module is built only into a disposable test app. The two service imports of
// the resolver customer point here; every other consumer keeps its normal services.
import { decodeBase64, encodeBase64, VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { Disposable, MutableDisposable } from '../../../src/vs/base/common/lifecycle.js';
import { constObservable, observableValue } from '../../../src/vs/base/common/observable.js';
import { isWeb } from '../../../src/vs/base/common/platform.js';
import type { IChannel } from '../../../src/vs/base/parts/ipc/common/ipc.js';
import { AgentHostProtocolClient } from '../../../src/vs/platform/agentHost/browser/agentHostProtocolClient.js';
import { WebPubSubRelayTransport, type IWebSocketLike, type IWebPubSubRelayTransportOptions } from '../../../src/vs/platform/agentHost/browser/webPubSubRelayTransport.js';
import type { AuthenticateParams } from '../../../src/vs/platform/agentHost/common/agent.js';
import { AgentHostClientConnectionKind } from '../../../src/vs/platform/agentHost/common/agentHostTelemetry.js';
import type { IAgentConnection, IGitHubEnvironmentServer } from '../../../src/vs/platform/agentHost/common/agentService.js';
import { cloudSandboxAddress } from '../../../src/vs/platform/agentHost/common/cloudSandboxAgentHost.js';
import { createDecorator, IInstantiationService } from '../../../src/vs/platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../src/vs/platform/instantiation/common/extensions.js';
import { IMainProcessService } from '../../../src/vs/platform/ipc/common/mainProcessService.js';

const id = 'env_fixture';
const address = cloudSandboxAddress(id);
const host = { id, kind: 'user-local', status: 'online', name: 'Local server fixture' };

declare const GHENV_SERVICE: boolean;

function testSocket(channel: Pick<IChannel, 'call'>): IWebSocketLike {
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
	abstract readonly channel: Pick<IChannel, 'call'>;
	private readonly protocol = this._register(new MutableDisposable<AgentHostProtocolClient>());
	constructor(@IInstantiationService private readonly instantiationService: IInstantiationService) {
		super();
	}
	enabled = true;
	accountKey = 'fixture';
	hosts = constObservable([host]);
	ownEnvironmentId = constObservable(undefined);
	discoveredOnlineHostIds = observableValue(this, new Set<string>());
	onDidChangeConnections = Event.None;
	gitHubEnvironmentServer = observableValue<IGitHubEnvironmentServer | undefined>(this, undefined);
	client: Pick<IAgentConnection, 'clientConnectionKind' | 'acquireGitHubEnvironmentServer'> = {
		clientConnectionKind: AgentHostClientConnectionKind.MissionControl,
		acquireGitHubEnvironmentServer: async () => this.gitHubEnvironmentServer
	};

	async initialize() { }
	async refresh() {
		this.discoveredOnlineHostIds.set(new Set([id]), undefined);
	}
	async connect(selected: string, token: CancellationToken) {
		if (selected !== id || token.isCancellationRequested) {
			throw new Error('Unexpected fixture target');
		}
		const channel = this.channel;
		if (GHENV_SERVICE) {
			if (!this.protocol.value) {
				const { authentication, ...options } = await channel.call<IWebPubSubRelayTransportOptions & { authentication: AuthenticateParams }>('bootstrap');
				const transport = this.instantiationService.createInstance(WebPubSubRelayTransport, {
					...options, clientConnectionKind: AgentHostClientConnectionKind.MissionControl,
					webSocketFactory: () => testSocket(channel)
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
			this.client = this.protocol.value;
			return;
		}
		const connectionToken = await channel.call<string>('info');
		if (token.isCancellationRequested) {
			throw new Error('Fixture closed');
		}
		this.gitHubEnvironmentServer.set({
			connectionToken,
			async openStream() {
				const handle = await channel.call<number>('open');
				return {
					read: () => channel.call<VSBuffer | undefined>('read', handle),
					write: data => channel.call<void>('write', [handle, data]),
					drain: () => channel.call<void>('drain', handle),
					end: () => channel.call<void>('end', handle),
					dispose: () => channel.call('close', handle)
				};
			}
		}, undefined);
	}
	getEntryByAddress(key: string) {
		if (key === address) {
			return { name: host.name, connection: { type: 'cloudSandbox', address, environmentId: id, environmentKind: host.kind } };
		}
		return undefined;
	}
	getConnection(key: string) {
		return key === address ? this.client : undefined;
	}
}

class DesktopFixture extends FixtureServices {
	readonly channel: IChannel;
	constructor(@IMainProcessService main: IMainProcessService, @IInstantiationService instantiationService: IInstantiationService) {
		super(instantiationService);
		this.channel = main.getChannel('ghenv-fixture');
	}
}

class BrowserFixture extends FixtureServices {
	readonly channel = {
		async call<T>(command: string, arg?: number | string | [number, VSBuffer]): Promise<T> {
			const binding = (window as Window & { ghenvFixture?: (name: string, handle?: number | string, bytes?: string) => Promise<unknown> }).ghenvFixture;
			if (!binding) {
				throw new Error('No browser fixture');
			}
			const result = Array.isArray(arg) ? await binding(command, arg[0], encodeBase64(arg[1])) : await binding(command, arg);
			return (command === 'read' && typeof result === 'string' ? decodeBase64(result) : result) as T;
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
