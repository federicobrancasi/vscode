/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { decodeBase64, encodeBase64, VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { vNumber, vObj, vOptionalProp, vString } from '../../../src/vs/base/common/validation.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AgentHostProtocolClient, type IAgentHostProtocolClientOptions } from '../../../src/vs/platform/agentHost/browser/agentHostProtocolClient.js';
import { AgentHostFileSystemProvider } from '../../../src/vs/platform/agentHost/common/agentHostFileSystemProvider.js';
import type { IAgentHostResourceService } from '../../../src/vs/platform/agentHost/common/agentHostResourceService.js';
import { AgentHostClientConnectionKind } from '../../../src/vs/platform/agentHost/common/agentHostTelemetry.js';
import type { IAgentService } from '../../../src/vs/platform/agentHost/common/agentService.js';
import { NullAgentHostOTelService } from '../../../src/vs/platform/agentHost/common/otel/agentHostOTelService.js';
import type { ProtocolMessage } from '../../../src/vs/platform/agentHost/common/state/sessionProtocol.js';
import { type IProtocolServer, type IProtocolTransport, parseProtocolMessage } from '../../../src/vs/platform/agentHost/common/state/sessionTransport.js';
import { AgentHostClientConnectionService } from '../../../src/vs/platform/agentHost/node/agentHostClientConnectionService.js';
import { NullAgentHostClientForwardingService } from '../../../src/vs/platform/agentHost/node/agentHostClientForwarding.js';
import { AgentHostManagedSettingsService } from '../../../src/vs/platform/agentHost/node/agentHostManagedSettingsService.js';
import { AgentHostStateManager } from '../../../src/vs/platform/agentHost/node/agentHostStateManager.js';
import { type IProtocolServerConfig, ProtocolServerHandler } from '../../../src/vs/platform/agentHost/node/protocolServerHandler.js';
import { MockDevContainerService } from '../../../src/vs/platform/agentHost/test/common/mockDevContainerService.js';
import { createTestAgentHostProxyResolver } from '../../../src/vs/platform/agentHost/test/node/agentServiceTestUtils.js';
import { createTestChatOwnershipService } from '../../../src/vs/platform/agentHost/test/node/chatOwnershipTestUtils.js';
import type { IAssignmentService } from '../../../src/vs/platform/assignment/common/assignment.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { NullTelemetryService } from '../../../src/vs/platform/telemetry/common/telemetryUtils.js';
import type { IWorkspaceTrustEnablementService, IWorkspaceTrustManagementService, IWorkspaceTrustRequestService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { FixtureRelay } from './relay.mjs';

type Invocation = (command: string, arg?: number | [number, VSBuffer]) => Promise<number | string | VSBuffer | undefined | void>;

const loadEstimator = { hasHighLoad: () => false };

export function installProtocolServer(store: DisposableStore, server: IProtocolServer, config: IProtocolServerConfig) {
	const log = new NullLogService();
	const state = store.add(new AgentHostStateManager(log));
	store.add(new ProtocolServerHandler(upcastPartial<IAgentService>({
		onMcpNotification: Event.None, addSubscriber() { }, unsubscribe() { }, dispatchAction() { },
		async authenticate(params, scope) {
			assert.ok(scope);
			await scope.authenticate(params, [params.resource]);
			return { authenticated: true };
		},
		async subscribe(resource) {
			const snapshot = state.getSnapshot(resource.toString());
			assert.ok(snapshot);
			return snapshot;
		}
	}), state, server, { relayRootMeta: {}, loadEstimator, ...config },
		store.add(new AgentHostFileSystemProvider()), log, NullTelemetryService, store.add(new AgentHostManagedSettingsService()),
		store.add(new AgentHostClientConnectionService()), store.add(new MockDevContainerService()), NullAgentHostOTelService,
		createTestChatOwnershipService(state), createTestAgentHostProxyResolver(), NullAgentHostClientForwardingService));
}

export function createProtocolClient(store: DisposableStore, transport: IProtocolTransport, options: Pick<IAgentHostProtocolClientOptions, 'clientId' | 'trustedEditorTransport'>) {
	return store.add(new AgentHostProtocolClient('fixture', transport, { ...options, loadEstimator }, new NullLogService(),
		upcastPartial<IAgentHostResourceService>({ connectionClosed() { } }), new TestConfigurationService(), NullTelemetryService,
		upcastPartial<IWorkspaceTrustEnablementService>({ isWorkspaceTrustEnabled: () => true }), upcastPartial<IWorkspaceTrustManagementService>({ onDidChangeTrustedFolders: Event.None, onDidChangeTrust: Event.None, getTrustedUris: () => [] }),
		upcastPartial<IWorkspaceTrustRequestService>({}), upcastPartial<IAssignmentService>({ onDidRefetchAssignments: Event.None, getCurrentExperiments: async () => undefined })));
}

/** One local test lane, with a dedicated fixture-only request vocabulary. No live host registers these methods. */
export async function fixtureProtocol(invoke: Invocation, store: DisposableStore, lane = { version: 1, authenticated: true, passive: false }) {
	const toHost = store.add(new Emitter<ProtocolMessage>());
	const toClient = store.add(new Emitter<ProtocolMessage>());
	const connections = store.add(new Emitter<IProtocolTransport>());
	const closed = store.add(new Emitter<void>());
	const relay = store.add(new FixtureRelay());
	const commands = ['open', 'read', 'write', 'drain', 'end', 'close'];
	const prefix = 'x-ghenv-fixture/';
	const clientId = 'fixture';
	const requestSchema = vObj({ id: vNumber(), data: vOptionalProp(vString()) });
	const replySchema = vObj({ data: vString() });
	let active = true;
	const transport = (host: boolean): IProtocolTransport => ({
		clientConnectionKind: AgentHostClientConnectionKind.MissionControl,
		relayClientId: host ? clientId : undefined,
		relayHandshakeMeta: host ? { 'x-ghenv-fixture': lane.version } : undefined,
		relayPassive: host && lane.passive,
		get relayAuthentication() { return host ? { authenticated: lane.authenticated, resource: 'fixture', owner: clientId } : undefined; },
		onMessage: host ? toHost.event : toClient.event,
		onClose: closed.event,
		send(message) {
			if (!active) {
				throw new Error('Test lane closed');
			}
			const text = JSON.stringify(message);
			queueMicrotask(() => {
				if (active) {
					(host ? toClient : toHost).fire(parseProtocolMessage(text));
				}
			});
		},
		dispose() { active = false; }
	});
	const requests = new Map(commands.map(command => [prefix + command, {
		readOnly: false,
		async handle(params: unknown, check: () => void) {
			check();
			if (command === 'open') {
				const id = await invoke('open');
				assert.ok(typeof id === 'number');
				try {
					check();
					assert.ok(active);
				} catch (error) {
					await invoke('close', id);
					throw error;
				}
				return id;
			}
			const request = requestSchema.validate(params).content;
			assert.ok(request && Number.isSafeInteger(request.id));
			const { id, data } = request;
			if (command === 'write') {
				assert.ok(typeof data === 'string');
				const bytes = await relay.transfer(id, 'to-host', decodeBase64(data));
				check();
				await invoke(command, [id, bytes]);
			} else {
				const result = await invoke(command, id);
				check();
				if (result instanceof VSBuffer) {
					return { data: encodeBase64(await relay.transfer(id, 'to-client', result)) };
				}
				if (command === 'close') {
					relay.close(id);
				}
			}
			return null;
		}
	}]));
	installProtocolServer(store, { address: 'fixture', onConnection: connections.event, dispose() { } }, {
		extension: {
			requests, rootMeta: {}, rootConfig: { schema: { type: 'object', properties: {} }, values: {} },
			onDidEmitAction: Event.None, async initialize() { }
		}
	});
	connections.fire(transport(true));
	const client = createProtocolClient(store, transport(false), { clientId });
	await client.connect();
	if (client.initializeResult.get()?._meta?.['x-ghenv-fixture'] !== 1) {
		throw new Error('Unsupported fixture protocol version');
	}
	console.log('GHENV_FIXTURE AHP negotiated');
	return async (command: string, arg?: number | [number, VSBuffer]) => {
		assert.ok(commands.includes(command));
		if (Array.isArray(arg) && arg[1].byteLength > 256 * 1024) {
			for (let i = 0; i < arg[1].byteLength; i += 256 * 1024) {
				await client.sendHostExtensionRequest('x-ghenv-fixture/write', { id: arg[0], data: encodeBase64(arg[1].slice(i, i + 256 * 1024)) });
			}
			return;
		}
		const params = Array.isArray(arg) ? { id: arg[0], data: encodeBase64(arg[1]) } : { id: arg };
		const response = await client.sendHostExtensionRequest(`x-ghenv-fixture/${command}`, params);
		if (command === 'read' && response !== null) {
			const reply = replySchema.validate(response).content;
			assert.ok(reply);
			return decodeBase64(reply.data);
		}
		if (command === 'close') {
			console.log('GHENV_FIXTURE relay', relay.stats());
		}
		return response ?? undefined;
	};
}
