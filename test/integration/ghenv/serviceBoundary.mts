/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { DisposableStore, toDisposable } from '../../../src/vs/base/common/lifecycle.js';
import type { IGitHubEnvironmentServer } from '../../../src/vs/platform/agentHost/common/agentService.js';
import { RELIABLE_JSON_SUBPROTOCOL } from '../../../src/vs/platform/agentHost/common/webPubSub/framing.js';
import { MissionControlServerEndpoint } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlServerEndpoint.js';
import { installProtocolServer } from './protocol.mjs';
import { createTestRelay } from './service.mjs';
import { armTestOwner, testEndpoint, testOwner } from './owner.mjs';

/** Count actual server sockets, not publish acknowledgements or stream IDs that restart on reconnect. */
function recordEvidence(lane: string, endpoint: IGitHubEnvironmentServer): IGitHubEnvironmentServer {
	let next = 0;
	return {
		connectionToken: endpoint.connectionToken,
		async openStream(token) {
			const socket = await endpoint.openStream(token);
			const stream = ++next;
			const seen = new Set<string>();
			const record = (event: string) => {
				if (!seen.has(event)) {
					seen.add(event);
					console.log('GHENV_FIXTURE', JSON.stringify({ lane, stream, event }));
				}
			};
			record('open');
			return {
				async read() {
					const data = await socket.read();
					if (data?.byteLength) {
						record('read');
					}
					return data;
				},
				async write(data) {
					await socket.write(data);
					record('write');
				},
				drain: () => socket.drain(),
				end: () => socket.end(),
				dispose: () => {
					socket.dispose();
					record('close');
				}
			};
		}
	};
}

/** The only connection across the editor test bridge is the outer Web PubSub socket. */
export async function serviceBoundary(store: DisposableStore, path: string, token: string) {
	const relay = await createTestRelay(store);
	const server = recordEvidence(relay.options.clientId, store.add(new MissionControlServerEndpoint(path, token)));
	const { access, owner } = testOwner(store, relay, testEndpoint(server));
	await armTestOwner(store, owner);
	installProtocolServer(store, relay.server, { scopedRelayCredentials: true, gitHubEnvironmentServer: access });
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
