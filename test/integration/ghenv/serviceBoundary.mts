/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { DisposableStore, toDisposable } from '../../../src/vs/base/common/lifecycle.js';
import { observableValue } from '../../../src/vs/base/common/observable.js';
import { gitHubEnvironmentServerMethod, readGitHubEnvironmentServerFrame } from '../../../src/vs/platform/agentHost/common/gitHubEnvironmentServerProtocol.js';
import { isJsonRpcNotification } from '../../../src/vs/platform/agentHost/common/state/sessionProtocol.js';
import { RELIABLE_JSON_SUBPROTOCOL } from '../../../src/vs/platform/agentHost/common/webPubSub/framing.js';
import type { IGitHubEnvironmentServerGrant } from '../../../src/vs/platform/agentHost/node/gitHubEnvironmentServerHost.js';
import { MissionControlServerEndpoint } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlServerEndpoint.js';
import { installProtocolServer } from './protocol.mjs';
import { createTestRelay } from './service.mjs';

/** The only connection across the editor test bridge is the outer Web PubSub socket. */
export async function serviceBoundary(store: DisposableStore, path: string, token: string) {
	const relay = await createTestRelay(store);
	const grant = observableValue<IGitHubEnvironmentServerGrant | undefined>('owner opt-in', {
		owner: '123', expiresAt: Date.now() + 15 * 60_000, server: store.add(new MissionControlServerEndpoint(path, token))
	});
	installProtocolServer(store, relay.server, { scopedRelayCredentials: true, gitHubEnvironmentServer: grant });
	store.add(relay.server.onConnection(lane => {
		const seen = new Set<string>();
		store.add(lane.onMessage(message => {
			if (!isJsonRpcNotification(message) || String(message.method) !== gitHubEnvironmentServerMethod) {
				return;
			}
			const frame = readGitHubEnvironmentServerFrame(message.params);
			if (!frame || (frame.kind !== 'data' && frame.kind !== 'credit')) {
				return;
			}
			const key = `${frame.stream}:${frame.kind}`;
			if (!seen.has(key)) {
				seen.add(key);
				console.log('GHENV_FIXTURE', JSON.stringify({ id: frame.stream, direction: frame.kind === 'data' ? 'write' : 'read', ...relay.stats() }));
			}
		}));
	}));
	const { webSocketFactory, clientId, url, joinGroups, toHostGroup, groupValidation } = relay.options;
	assert.ok(webSocketFactory);
	const socket = webSocketFactory(url, RELIABLE_JSON_SUBPROTOCOL);
	const queue: string[] = [];
	let waiting: DeferredPromise<void> | undefined;
	let closed = false;
	socket.onmessage = event => {
		assert.ok(typeof event.data === 'string' && queue.length < 1024);
		queue.push(event.data);
		waiting?.complete();
	};
	socket.onclose = () => {
		closed = true;
		waiting?.complete();
	};
	store.add(toDisposable(() => {
		closed = true;
		waiting?.complete();
		socket.close();
	}));
	return async (command: string, arg?: string) => {
		switch (command) {
			case 'bootstrap':
				return { clientId, url, joinGroups, toHostGroup, groupValidation, authentication: relay.authentication };
			case 'send':
				assert.ok(!closed && typeof arg === 'string');
				socket.send(arg);
				return;
			case 'receive':
				assert.ok(!waiting);
				if (!closed && !queue.length) {
					waiting = new DeferredPromise<void>();
					await waiting.p;
					waiting = undefined;
				}
				return closed ? undefined : queue.splice(0);
			case 'close':
				relay.disconnect();
				return;
			default:
				throw new Error('Unsupported test socket operation');
		}
	};
}
