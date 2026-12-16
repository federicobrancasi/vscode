/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import type { AgentHostProtocolClient } from '../../../src/vs/platform/agentHost/browser/agentHostProtocolClient.js';
import type { IWebPubSubRelayTransportOptions, IWebSocketLike } from '../../../src/vs/platform/agentHost/browser/webPubSubRelayTransport.js';
import { AgentHostClientConnectionKind } from '../../../src/vs/platform/agentHost/common/agentHostTelemetry.js';
import { RELIABLE_JSON_SUBPROTOCOL } from '../../../src/vs/platform/agentHost/common/webPubSub/framing.js';
import { MissionControlAuthentication, MissionControlSealing, sealMissionControlCredential } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlAuthentication.js';
import { MissionControlControlVerifier, type IMissionControlSigningKey, type IMissionControlSpawn } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlControl.js';
import { MissionControlProtocolServer } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlProtocolServer.js';

const owner = '123';
const environment = 'env_fixture';
const resource = 'https://identity.invalid';
const url = 'wss://relay.invalid/client/hubs/fixture';
const control = `user.${owner}.env.${environment}.control`;

function signingFixture() {
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
	const key: IMissionControlSigningKey = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' };
	function spawn(clientId: string): IMissionControlSpawn {
		const payload = { kind: 'spawn_request', client_id: clientId, spawn_request_id: randomUUID(), passive: false } as const;
		const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: key.alg, kid: key.kid })).toString('base64url');
		const claims = Buffer.from(JSON.stringify({
			iat: Math.floor(Date.now() / 1000), jti: randomUUID(), user_id: owner, environment_id: environment, kind: payload.kind, payload,
		})).toString('base64url');
		const input = `${header}.${claims}`;
		const signature = sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
		// Mission Control requires canonical low-S P-256 signatures.
		const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
		const s = BigInt(`0x${signature.subarray(32).toString('hex')}`);
		if (s > order / 2n) {
			Buffer.from((order - s).toString(16).padStart(64, '0'), 'hex').copy(signature, 32);
		}
		return { ...payload, signature: `${input}.${signature.toString('base64url')}` };
	}
	return { key, spawn };
}

type Side = 'host' | 'client';
type Command =
	| { type: 'joinGroup'; group: string; ackId: number }
	| { type: 'leaveGroup'; group: string }
	| { type: 'sendToGroup'; group: string; ackId: number; dataType: 'json'; data: object }
	| { type: 'sequenceAck'; sequenceId: number };

/** A single private WPS connection pair. Only the service sees outer frames; both transports own their AHP codecs. */
export async function createTestRelay(store: DisposableStore) {
	await MissionControlSealing.ready();
	const sealing = store.add(new MissionControlSealing());
	const recipient = sealing.advertisedKeys.find(key => key.use === 'auth-token');
	assert.ok(recipient);
	const fixtureValue = randomUUID();
	const authentication = {
		resource,
		token: await sealMissionControlCredential({ resource, token: fixtureValue, key: { ...recipient, use: 'auth-token' } }),
	};
	const identity: typeof fetch = async (input, init) => {
		if (String(input) !== `${resource}/user` || new Headers(init?.headers).get('Authorization') !== `Bearer ${fixtureValue}`) {
			return new Response(null, { status: 401 });
		}
		return Response.json({ id: Number(owner), type: 'User' });
	};

	const { key, spawn } = signingFixture();
	const clientId = randomUUID();
	const prefix = `user.${owner}.env.${environment}.client.${clientId}`;
	const toHostGroup = `${prefix}.to-host`;
	const joinGroups = [`${prefix}.broadcast`, `${prefix}.to-client`];
	const joined = new Map<string, Side>();
	const sequence = { host: 0, client: 0 };
	const acknowledged = { host: 0, client: 0 };
	const counts = { toHost: 0, toClient: 0 };
	let opened = false;
	let closed = false;
	const host = Object.assign(new EventEmitter(), { send: (data: string) => send('host', data), close: disconnect });
	const client: IWebSocketLike = {
		onopen: null, onmessage: null, onclose: null, onerror: null,
		send: data => send('client', data), close: disconnect,
	};

	function disconnect(): void {
		if (!closed) {
			closed = true;
			host.emit('close', 1006);
			client.onclose?.({ code: 1006, reason: '' });
			host.removeAllListeners();
		}
	}

	function deliver(side: Side, frame: object): void {
		const data = JSON.stringify(frame);
		if (side === 'host') {
			host.emit('message', data);
		} else {
			client.onmessage?.({ data });
		}
	}

	function forward(side: Side, group: string, data: object): void {
		assert.equal(joined.get(group), side);
		deliver(side, { type: 'message', from: 'group', fromUserId: owner, group, dataType: 'json', sequenceId: ++sequence[side], data });
	}

	function send(side: Side, data: string): void {
		assert.ok(!closed, 'Fixture relay closed');
		const command: Command = JSON.parse(data);
		if (command.type === 'sequenceAck') {
			assert.ok(command.sequenceId > acknowledged[side] && command.sequenceId <= sequence[side]);
			acknowledged[side] = command.sequenceId;
			return;
		}
		if (command.type === 'leaveGroup') {
			assert.equal(joined.get(command.group), side);
			joined.delete(command.group);
			return;
		}
		// A synchronous ack could complete the client handshake before its second join is sent.
		queueMicrotask(() => {
			if (closed) {
				return;
			}
			if (command.type === 'joinGroup') {
				assert.ok((side === 'host' ? [control, toHostGroup] : joinGroups).includes(command.group));
				joined.set(command.group, side);
				if (side === 'client' && joinGroups.every(group => joined.has(group))) {
					forward('host', control, spawn(clientId));
				}
			} else {
				assert.equal(command.type, 'sendToGroup');
				assert.equal(command.dataType, 'json');
				if (side === 'client') {
					assert.equal(command.group, toHostGroup);
					counts.toHost++;
					forward('host', command.group, command.data);
				} else {
					counts.toClient++;
					forward('client', command.group, command.data);
				}
			}
			if (!closed) {
				deliver(side, { type: 'ack', ackId: command.ackId, success: true });
			}
		});
	}

	const server = store.add(new MissionControlProtocolServer(
		{ url, access_token: randomUUID(), groups: { control } },
		owner, environment, new MissionControlControlVerifier(environment, owner, [key]),
		() => host, error => {
			if (!closed) {
				throw error;
			}
		},
		() => new MissionControlAuthentication(sealing, owner, resource, identity, false), sealing.rootMeta,
	));
	const connected = { type: 'system', event: 'connected' };
	const ready = server.connect();
	host.emit('open');
	deliver('host', connected);
	await ready;

	const options: IWebPubSubRelayTransportOptions = {
		clientConnectionKind: AgentHostClientConnectionKind.MissionControl,
		url: `${url}?clientId=${clientId}&access_token=${randomUUID()}`,
		clientId, toHostGroup, joinGroups,
		groupValidation: { expected: { uid: owner, eid: environment, cid: clientId } },
		webSocketFactory: (_url, protocol) => {
			assert.equal(protocol, RELIABLE_JSON_SUBPROTOCOL);
			assert.ok(!opened && !closed, 'Fixture relay is single-use');
			opened = true;
			queueMicrotask(() => {
				if (!closed) {
					client.onopen?.();
					deliver('client', connected);
				}
			});
			return client;
		},
	};
	return {
		server, options, authentication, disconnect,
		async authenticate(client: AgentHostProtocolClient): Promise<void> {
			await client.authenticate(authentication);
		},
		stats: () => ({ ...counts }),
	};
}
