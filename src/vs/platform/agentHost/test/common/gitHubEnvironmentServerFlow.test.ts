/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { ServerFlow } from './gitHubEnvironmentServerFlow.js';

suite('GitHubEnvironmentServerFlow', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('requires readiness and drops queued work on close', async () => {
		const sent: number[] = [];
		const flow = store.add(new ServerFlow(frame => sent.push(frame.stream), 4));
		const data = VSBuffer.fromString('test');
		assert.throws(() => flow.write(1, data), /not ready/);
		flow.open(1);
		flow.write(1, data);
		assert.throws(() => flow.open(1), /Cannot open/);
		const closed = assert.rejects(flow.drain(1), /Stream closed/);
		flow.close(1);
		flow.close(1);
		await closed;
		assert.deepStrictEqual(sent, []);
	});

	for (const windowKiB of [256, 512]) {
		test(`interleaves 512 KiB writes and lets a consuming peer progress with a ${windowKiB} KiB window`, async () => {
			const frames: [number, number, number][] = [];
			let consumeBoth = false;
			const flow = store.add(new ServerFlow(({ stream, offset, data }) => {
				frames.push([stream, offset, data.byteLength]);
				if (stream === 2 || consumeBoth) {
					flow.credit(stream, offset + data.byteLength);
				}
			}, windowKiB * 1024));
			const data = VSBuffer.wrap(new Uint8Array(512 * 1024));
			for (const stream of [1, 2]) {
				flow.open(stream);
				flow.write(stream, data);
			}
			const first = flow.drain(1);
			await flow.drain(2);
			const beforeCredit = frames.length;
			consumeBoth = true;
			flow.credit(1, windowKiB * 1024);
			await first;

			const size = 16 * 1024;
			const expected = Array.from({ length: 32 }, (_, index) => [index * size, size]);
			assert.deepStrictEqual({
				beforeCredit,
				rounds: frames.slice(0, 6).map(([stream]) => stream),
				first: frames.filter(([stream]) => stream === 1).map(([, ...frame]) => frame),
				second: frames.filter(([stream]) => stream === 2).map(([, ...frame]) => frame),
			}, { beforeCredit: 32 + windowKiB / 16, rounds: [1, 2, 1, 2, 1, 2], first: expected, second: expected });
		});
	}

	test('partial credit is cumulative and drain waits for consumption only through its write boundary', async () => {
		const sent: [number, string][] = [];
		const flow = store.add(new ServerFlow(({ offset, data }) => sent.push([offset, data.toString()]), 3));
		flow.open(1);
		const data = VSBuffer.fromString('abcd');
		flow.write(1, data);
		data.buffer.fill(0);
		const first = flow.drain(1);
		flow.write(1, VSBuffer.fromString('ef'));
		const second = assert.rejects(flow.drain(1), /Stream closed/);
		await Promise.resolve();
		flow.credit(1, 1);
		flow.credit(1, 1);
		await Promise.resolve();
		flow.credit(1, 4);
		await first;
		flow.close(1);
		await second;
		assert.deepStrictEqual(sent, [[0, 'abc'], [3, 'd'], [4, 'ef']]);
	});

	test('rejects invalid windows and fails a stream on impossible or regressing consumption', async () => {
		for (const windowBytes of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			assert.throws(() => new ServerFlow(() => { }, windowBytes), /Invalid stream window/);
		}
		const sent: number[] = [];
		const flow = store.add(new ServerFlow(frame => sent.push(frame.offset), 2));
		const invalid = [-1, 0, 1.5, 3, Number.NaN, Number.MAX_SAFE_INTEGER + 1];
		for (const credit of invalid) {
			flow.open(1);
			flow.write(1, VSBuffer.fromString('abc'));
			await Promise.resolve();
			flow.credit(1, 1);
			const failed = assert.rejects(flow.drain(1), /Invalid stream credit/);
			assert.throws(() => flow.credit(1, credit), /Invalid stream credit/);
			await failed;
			flow.close(1);
		}
		assert.deepStrictEqual(sent, invalid.map(() => 0));
	});

	test('bounds writes per stream and in aggregate, releasing reservations only once', async () => {
		const flow = store.add(new ServerFlow(({ stream, offset, data }) => {
			if (stream === 2) {
				flow.credit(stream, offset + data.byteLength);
			}
		}, 16 * 1024));
		const data = VSBuffer.wrap(new Uint8Array(1024 * 1024));
		const one = VSBuffer.fromString('x');
		for (const stream of [1, 2, 3, 4]) {
			flow.open(stream);
			flow.write(stream, data);
			assert.throws(() => flow.write(stream, one), /capacity exceeded/);
		}
		flow.open(5);
		assert.throws(() => flow.write(5, one), /capacity exceeded/);
		flow.close(1);
		flow.close(1);
		flow.write(5, data);
		flow.open(6);
		assert.throws(() => flow.write(6, one), /capacity exceeded/);
		await flow.drain(2);
		flow.write(6, data);
	});

	test('isolates send failure and stops a round on reentrant disposal', async () => {
		const failure = new Error('Synthetic failure');
		const sent: number[] = [];
		const flow = store.add(new ServerFlow(({ stream }) => {
			sent.push(stream);
			if (stream === 1) {
				throw failure;
			}
			flow.dispose();
		}, 1));
		for (const stream of [1, 2, 3]) {
			flow.open(stream);
			flow.write(stream, VSBuffer.fromString('ab'));
		}
		await Promise.all([
			assert.rejects(flow.drain(1), error => error === failure),
			assert.rejects(flow.drain(2), /Stream closed/),
			assert.rejects(flow.drain(3), /Stream closed/),
		]);
		assert.throws(() => flow.open(4), /Cannot open/);
		assert.deepStrictEqual(sent, [1, 2]);
	});
});
