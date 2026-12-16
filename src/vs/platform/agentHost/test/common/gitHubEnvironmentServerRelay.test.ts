/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { timeout } from '../../../../base/common/async.js';
import { decodeBase64, encodeBase64, VSBuffer } from '../../../../base/common/buffer.js';
import { vNumber, vObj, vString } from '../../../../base/common/validation.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { DEFAULT_MAX_CHUNK_BYTES, Reassembler } from '../../common/webPubSub/chunking.js';
import { buildPublish, parseInbound } from '../../common/webPubSub/framing.js';
import { ServerFlow } from './gitHubEnvironmentServerFlow.js';

const record = vObj({ stream: vNumber(), offset: vNumber(), data: vString() });

/** Test-only framing: Web PubSub publishes are delivered as group messages, not as publish ACKs. */
function relay(direction: 'to-host' | 'to-client') {
	const group = `user.test.env.fixture.client.desktop.${direction}`;
	const generation = direction === 'to-client' ? 1 : undefined;
	const reassembler = new Reassembler();
	const received = [VSBuffer.alloc(512 * 1024 + 1), VSBuffer.alloc(5)];
	const offsets = [0, 0];
	let ack = 0;
	const deliver = (stream: number, offset: number, data: VSBuffer) => {
		const payload = { stream, offset, data: encodeBase64(data) };
		const frames = buildPublish({ payload, group, generation, nextAckId: () => ++ack });
		assert.strictEqual(frames.length, 1, 'a stream record must not require a second layer of chunking');
		const wire = JSON.stringify(frames[0]);
		assert.ok(VSBuffer.fromString(wire).byteLength < DEFAULT_MAX_CHUNK_BYTES);
		const inbound = parseInbound({ ...JSON.parse(wire), type: 'message', from: 'group' }, { reassembler });
		assert.strictEqual(inbound.kind, 'payload');
		assert.strictEqual(inbound.generation, generation);
		const frame = record.validate(inbound.payload).content;
		assert.ok(frame);
		assert.strictEqual(frame.offset, offsets[frame.stream], 'unexpected stream offset');
		const bytes = decodeBase64(frame.data);
		received[frame.stream].set(bytes, frame.offset);
		offsets[frame.stream] += bytes.byteLength;
	};
	return { deliver, received, offsets };
}

suite('GitHub Environment server relay framing', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	for (const windowKiB of [256, 512]) {
		test(`duplex control traffic progresses while bulk consumption is stalled at ${windowKiB} KiB`, async () => {
			const window = windowKiB * 1024;
			const bulk = VSBuffer.wrap(Uint8Array.from({ length: 512 * 1024 + 1 }, (_, i) => (i * 17 + 11) % 256));
			await Promise.all((['to-host', 'to-client'] as const).map(async direction => {
				const peer = relay(direction);
				const flow = store.add(new ServerFlow(({ stream, offset, data }) => {
					peer.deliver(stream, offset, data);
					if (stream === 1) {
						flow.credit(stream, peer.offsets[stream]);
					}
				}, window));
				flow.open(0);
				flow.open(1);
				flow.write(0, bulk);
				// Let all eligible microtask rounds finish without returning any bulk credit.
				await timeout(0);
				flow.write(1, VSBuffer.fromString('probe'));
				await flow.drain(1);
				assert.deepStrictEqual([peer.offsets[0], peer.received[1].toString()], [window, 'probe']);

				flow.credit(0, 1);
				await timeout(0);
				assert.strictEqual(peer.offsets[0], window + 1);
				flow.credit(0, peer.offsets[0]);
				await timeout(0);
				assert.strictEqual(peer.offsets[0], bulk.byteLength);
				flow.credit(0, bulk.byteLength);
				await flow.drain(0);
				assert.deepStrictEqual(peer.received[0].buffer, bulk.buffer);
			}));
		});
	}

	test('a missing or repeated frame fails before appending bytes', () => {
		const peer = relay('to-client');
		const data = VSBuffer.fromString('probe');
		assert.throws(() => peer.deliver(0, 5, data), /unexpected stream offset/);
		peer.deliver(0, 0, data);
		assert.throws(() => peer.deliver(0, 0, data), /unexpected stream offset/);
		assert.deepStrictEqual(peer.offsets, [5, 0]);
	});
});
