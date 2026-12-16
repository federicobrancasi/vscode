/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { FixtureRelay } from './relay.mjs';

type Direction = 'to-host' | 'to-client';

function bytes(size: number, seed: number): VSBuffer {
	const data = new Uint8Array(size);
	for (let i = 0, state = (seed >>> 0) || 1; i < size; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		data[i] = state >>> 24;
	}
	return VSBuffer.wrap(data);
}

async function streamAll(relay: FixtureRelay, stream: number, direction: Direction, data: VSBuffer, chunk: number): Promise<VSBuffer> {
	const parts: VSBuffer[] = [];
	for (let offset = 0; offset < data.byteLength; offset += chunk) {
		parts.push(await relay.transfer(stream, direction, data.slice(offset, offset + chunk)));
	}
	return VSBuffer.concat(parts, data.byteLength);
}

test('delivers >4MiB concurrent bidirectional binary data with integrity', { timeout: 10_000 }, async t => {
	const relay = new FixtureRelay();
	t.after(() => relay.dispose());
	assert.deepEqual(relay.stats(), { records: 0, wireBytes: 0 });
	const [outbound, inbound] = [bytes(4 * 1024 * 1024 + 137, 1), bytes(4 * 1024 * 1024 + 251, 2)];
	const [toHost, toClient] = await Promise.all([streamAll(relay, 1, 'to-host', outbound, 512 * 1024 + 17), streamAll(relay, 1, 'to-client', inbound, 512 * 1024 + 29)]);
	assert.equal(Buffer.compare(toHost.buffer, outbound.buffer), 0);
	assert.equal(Buffer.compare(toClient.buffer, inbound.buffer), 0);
	const { records, wireBytes } = relay.stats();
	assert.ok(records > 0 && wireBytes >= outbound.byteLength + inbound.byteLength);
});

test('interleaves concurrent multi-stream transfers across directions', { timeout: 10_000 }, async t => {
	const relay = new FixtureRelay();
	t.after(() => relay.dispose());
	const order: number[] = [];
	const specs: ReadonlyArray<readonly [number, Direction, VSBuffer]> = [
		[1, 'to-host', bytes(512 * 1024 + 13, 3)], [2, 'to-host', bytes(64, 4)],
		[3, 'to-client', bytes(512 * 1024 + 19, 5)], [4, 'to-client', bytes(64, 6)],
	];
	const received = await Promise.all(specs.map(async ([s, dir, data]) => { const out = await relay.transfer(s, dir, data); order.push(s); return out; }));
	specs.forEach(([, , data], i) => assert.equal(Buffer.compare(received[i].buffer, data.buffer), 0));
	assert.ok(order.indexOf(2) < order.indexOf(1) && order.indexOf(4) < order.indexOf(3));
	relay.close(1);
	const followup = bytes(4_099, 7);
	assert.equal(Buffer.compare((await relay.transfer(2, 'to-host', followup)).buffer, followup.buffer), 0);
});

test('cancels closed streams and disposed relay without hanging', { timeout: 10_000 }, async t => {
	const relay = new FixtureRelay();
	t.after(() => relay.dispose());
	const survData = bytes(65_537, 13);
	const [outP, inP, survP] = [relay.transfer(1, 'to-host', bytes(256 * 1024 + 13, 11)), relay.transfer(1, 'to-client', bytes(256 * 1024 + 17, 12)), relay.transfer(2, 'to-client', survData)];
	relay.close(1);
	await Promise.all([assert.rejects(outP, /closed/), assert.rejects(inP, /closed/)]);
	assert.deepStrictEqual((await survP).buffer, survData.buffer);
	const dispP = relay.transfer(3, 'to-host', bytes(256 * 1024 + 23, 14));
	relay.dispose();
	await assert.rejects(dispP, /closed/);
	await assert.rejects(relay.transfer(4, 'to-client', bytes(64, 15)), /Cannot open/);
});
