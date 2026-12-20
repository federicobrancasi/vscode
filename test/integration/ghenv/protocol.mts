/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AgentHostProtocolClient, type IAgentHostProtocolClientOptions } from '../../../src/vs/platform/agentHost/browser/agentHostProtocolClient.js';
import { AgentHostFileSystemProvider } from '../../../src/vs/platform/agentHost/common/agentHostFileSystemProvider.js';
import type { IAgentHostResourceService } from '../../../src/vs/platform/agentHost/common/agentHostResourceService.js';
import type { IAgentService } from '../../../src/vs/platform/agentHost/common/agentService.js';
import { NullAgentHostOTelService } from '../../../src/vs/platform/agentHost/common/otel/agentHostOTelService.js';
import type { IProtocolServer, IProtocolTransport } from '../../../src/vs/platform/agentHost/common/state/sessionTransport.js';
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
