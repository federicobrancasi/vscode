/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../base/common/async.js';
import { decodeBase64, encodeBase64, VSBuffer } from '../../../../base/common/buffer.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import type { IGitHubEnvironmentServerStream } from '../../common/agentService.js';
import { gitHubEnvironmentFrameBytes, gitHubEnvironmentMaxStreams, gitHubEnvironmentWindowBytes, type GitHubEnvironmentStreamFrame } from '../../common/gitHubEnvironmentServerProtocol.js';
import { GitHubEnvironmentStreamPool } from '../../common/gitHubEnvironmentServerStream.js';

function bytes(length: number, seed = 0): VSBuffer {
	const data = VSBuffer.alloc(length);
	for (let i = 0; i < length; i++) {
		data.buffer[i] = (i * 17 + seed) % 251;
	}
	return data;
}

async function readAll(stream: IGitHubEnvironmentServerStream): Promise<VSBuffer> {
	const chunks: VSBuffer[] = [];
	for (let chunk = await stream.read(); chunk; chunk = await stream.read()) {
		chunks.push(chunk);
	}
	return VSBuffer.concat(chunks);
}

suite('GitHubEnvironmentStreamPool', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	for (const windowKiB of [256, 512]) {
		const windowBytes = windowKiB * 1024;

		test(`pipelines both ways and interleaves streams while one reader stalls at ${windowKiB} KiB`, async () => {
			const sent: GitHubEnvironmentStreamFrame[] = [];
			const client: GitHubEnvironmentStreamPool = store.add(new GitHubEnvironmentStreamPool(frame => {
				sent.push(frame);
				host.receive(frame);
			}, windowBytes));
			const host = store.add(new GitHubEnvironmentStreamPool(frame => client.receive(frame), windowBytes));
			const bulk = client.open(2);
			const control = client.open(1);
			const peerControl = host.open(1);
			const peerBulk = host.open(2);
			const payload = bytes(4 * 1024 * 1024 + 1, 1);
			const probe = bytes(windowBytes + 1, 2);
			const writing = bulk.write(payload);
			const probing = control.write(probe);
			const ending = bulk.end();
			const [received, reply, ok] = await Promise.all([
				readAll(peerControl), readAll(bulk), readAll(control),
				probing, peerBulk.write(VSBuffer.fromString('reply')), peerControl.write(VSBuffer.fromString('ok')),
				control.end(), peerControl.end(), peerBulk.end(),
			]);
			const frames = sent.filter(frame => frame.kind === 'data');
			assert.deepStrictEqual({
				control: received.buffer, reply: reply.toString(), ok: ok.toString(),
				rounds: frames.slice(0, 6).map(frame => frame.stream),
				stalled: frames.filter(frame => frame.stream === 2).map(frame => frame.offset),
				ended: sent.some(frame => frame.stream === 2 && frame.kind === 'end'),
			}, {
				control: probe.buffer, reply: 'reply', ok: 'ok',
				rounds: [2, 1, 2, 1, 2, 1],
				stalled: Array.from({ length: windowBytes / gitHubEnvironmentFrameBytes }, (_, i) => i * gitHubEnvironmentFrameBytes),
				ended: false,
			});
			const [result] = await Promise.all([readAll(peerBulk), writing, ending]);
			assert.deepStrictEqual([result.buffer, client.has(2), host.has(2)], [payload.buffer, false, false]);
		});

		test(`counts the delivered but unacknowledged read against the ${windowKiB} KiB receive window`, async () => {
			const sent: GitHubEnvironmentStreamFrame[] = [];
			const pool = store.add(new GitHubEnvironmentStreamPool(frame => sent.push(frame), windowBytes));
			const stream = pool.open(1);
			const data = encodeBase64(bytes(gitHubEnvironmentFrameBytes));
			for (let offset = 0; offset < windowBytes; offset += gitHubEnvironmentFrameBytes) {
				pool.receive({ kind: 'data', stream: 1, offset, data });
			}
			await stream.read();
			pool.receive({ kind: 'data', stream: 1, offset: windowBytes, data: 'YQ==' });
			await assert.rejects(stream.read());
			assert.deepStrictEqual(sent, [{ kind: 'reset', stream: 1 }]);
		});
	}

	test('tiny writes stall before filling the relay publish queue, then resume on consumption', async () => {
		let sent = 0;
		const sender: GitHubEnvironmentStreamPool = store.add(new GitHubEnvironmentStreamPool(frame => {
			if (frame.kind === 'data') {
				sent++;
			}
			receiver.receive(frame);
		}));
		const receiver = store.add(new GitHubEnvironmentStreamPool(frame => sender.receive(frame)));
		const source = sender.open(1);
		const target = receiver.open(1);
		const data = bytes(513);
		const sending = (async () => {
			for (let i = 0; i < data.byteLength; i++) {
				await source.write(data.slice(i, i + 1));
			}
			await source.end();
		})();
		await timeout(0);
		assert.ok(sent > 1 && sent < 512);
		const [received] = await Promise.all([readAll(target), sending, target.end()]);
		assert.deepStrictEqual(received.buffer, data.buffer);
	});

	test('pipelined write waits for consumption, not receipt, and a reset releases the producer', async () => {
		const frames: GitHubEnvironmentStreamFrame[] = [];
		const second = new DeferredPromise<void>();
		const pool = store.add(new GitHubEnvironmentStreamPool(frame => {
			if (frames.push(frame) === 2) {
				second.complete();
			}
		}, 4));
		const stream = pool.open(1);
		const writing = stream.write(VSBuffer.fromString('abcdefghij'));
		await assert.rejects(stream.write(bytes(1)), /pending/);
		pool.receive({ kind: 'credit', stream: 1, consumed: 4 });
		await second.p;
		pool.receive({ kind: 'reset', stream: 1 });
		await assert.rejects(writing);
		assert.deepStrictEqual(frames.map(frame => frame.kind === 'data' && decodeBase64(frame.data).toString()), ['abcd', 'efgh']);
	});

	test('acknowledges the final socket write before returning queued EOF, without sending a reset', async () => {
		const sent: GitHubEnvironmentStreamFrame[] = [];
		const pool = store.add(new GitHubEnvironmentStreamPool(frame => sent.push(frame), 8));
		const stream = pool.open(1);
		const read = stream.read();
		await assert.rejects(stream.read());
		pool.receive({ kind: 'data', stream: 1, offset: 0, data: 'YWI=' });
		pool.receive({ kind: 'end', stream: 1 });
		const first = await read;
		const before = sent.length;
		const eof = await stream.read();
		await Promise.all([stream.end(), stream.end()]);
		stream.dispose();
		assert.deepStrictEqual([first?.toString(), before, eof, sent], ['ab', 0, undefined, [
			{ kind: 'credit', stream: 1, consumed: 2 }, { kind: 'end', stream: 1 },
		]]);
	});

	test('drain snapshots the submitted write and partial credit opens only the credited bytes', async () => {
		const sent: [number, string][] = [];
		const pool = store.add(new GitHubEnvironmentStreamPool(frame => {
			if (frame.kind === 'data') {
				sent.push([frame.offset, decodeBase64(frame.data).toString()]);
			}
		}, 3));
		const stream = pool.open(1);
		const write = stream.write(VSBuffer.fromString('abcd'));
		const first = stream.drain();
		await Promise.resolve();
		pool.receive({ kind: 'credit', stream: 1, consumed: 1 });
		pool.receive({ kind: 'credit', stream: 1, consumed: 1 });
		await write;
		const next = stream.write(VSBuffer.fromString('ef'));
		const second = assert.rejects(stream.drain());
		await Promise.resolve();
		pool.receive({ kind: 'credit', stream: 1, consumed: 4 });
		await Promise.all([first, next]);
		stream.dispose();
		await second;
		assert.deepStrictEqual(sent, [[0, 'abc'], [3, 'd'], [4, 'ef']]);
	});

	test('isolates missing, repeated, oversized, noncanonical and post-EOF data', async () => {
		const sent: GitHubEnvironmentStreamFrame[] = [];
		const pool = store.add(new GitHubEnvironmentStreamPool(frame => sent.push(frame), 256 * 1024));
		const healthy = pool.open(1);
		const malformed = ['', '!!!', 'YQ==more', 'YR==', encodeBase64(bytes(gitHubEnvironmentFrameBytes + 1))];
		let id = 1;
		for (const data of malformed) {
			const stream = pool.open(++id);
			const pending = assert.rejects(stream.read());
			pool.receive({ kind: 'data', stream: id, offset: 0, data });
			await pending;
		}
		for (const kind of ['missing', 'repeat', 'ended']) {
			const stream = pool.open(++id);
			const data = { kind: 'data', stream: id, offset: 0, data: 'YQ==' } as const;
			if (kind === 'repeat') {
				pool.receive(data);
			} else if (kind === 'ended') {
				pool.receive({ kind: 'end', stream: id });
			}
			pool.receive({ ...data, offset: kind === 'missing' ? 1 : 0 });
			await assert.rejects(stream.read());
		}
		pool.receive({ kind: 'data', stream: 1, offset: 0, data: 'YQ==' });
		assert.deepStrictEqual([(await healthy.read())?.toString(), sent], ['a', Array.from({ length: id - 1 }, (_, i) => ({ kind: 'reset', stream: i + 2 }))]);
	});

	test('invalid credit rejects a pending read, drain and end without sending EOF', async () => {
		const sent: GitHubEnvironmentStreamFrame[] = [];
		const pool = store.add(new GitHubEnvironmentStreamPool(frame => sent.push(frame), 2));
		const invalid = [-1, 0, 1.5, 3, Number.NaN, Number.MAX_SAFE_INTEGER + 1];
		for (const [i, consumed] of invalid.entries()) {
			const stream = pool.open(i + 1);
			await stream.write(VSBuffer.fromString('ab'));
			pool.receive({ kind: 'credit', stream: i + 1, consumed: 1 });
			const pending = [assert.rejects(stream.read()), assert.rejects(stream.drain()), assert.rejects(stream.end())];
			pool.receive({ kind: 'credit', stream: i + 1, consumed });
			await Promise.all(pending);
		}
		assert.deepStrictEqual(sent.map(frame => frame.kind), invalid.flatMap(() => ['data', 'reset']));
	});

	test('rejects windows that are empty, fractional, not a number or above the protocol window', () => {
		for (const windowBytes of [0, -1, 1.5, Number.NaN, gitHubEnvironmentWindowBytes + 1]) {
			assert.throws(() => new GitHubEnvironmentStreamPool(() => { }, windowBytes), /Invalid stream window/);
		}
	});

	test('bounds tiny frames and rejects duplicate, invalid and excess streams', async () => {
		const pool = store.add(new GitHubEnvironmentStreamPool(() => { }, 256 * 1024));
		const stream = pool.open(1);
		for (const id of [0, -1, 1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			assert.throws(() => pool.open(id));
		}
		for (let id = 2; id <= gitHubEnvironmentMaxStreams; id++) {
			pool.open(id);
		}
		assert.throws(() => pool.open(gitHubEnvironmentMaxStreams + 1));
		for (let offset = 0; offset <= 1024; offset++) {
			pool.receive({ kind: 'data', stream: 1, offset, data: 'YQ==' });
		}
		await assert.rejects(stream.read());
		pool.open(gitHubEnvironmentMaxStreams + 1);
	});

	test('disposal and reset settle outstanding operations and suppress queued frames and reset echoes', async () => {
		const sent: GitHubEnvironmentStreamFrame[] = [];
		const pool = store.add(new GitHubEnvironmentStreamPool(frame => sent.push(frame), 8));
		const pending: Promise<void>[] = [];
		for (const id of [1, 2, 3]) {
			const stream = pool.open(id);
			pending.push(assert.rejects(stream.write(bytes(9))), assert.rejects(stream.read()), assert.rejects(stream.end()), assert.rejects(stream.write(bytes(1))));
			if (id === 1) {
				pool.reset(id);
				stream.dispose();
			} else if (id === 2) {
				pool.receive({ kind: 'reset', stream: id });
			}
		}
		pool.dispose();
		await Promise.all(pending);
		assert.throws(() => pool.open(4));
		assert.deepStrictEqual(sent, [{ kind: 'reset', stream: 1 }]);
	});

	test('isolates a throwing transport and stops a round on reentrant pool disposal', async () => {
		const sent: number[] = [];
		const pool = store.add(new GitHubEnvironmentStreamPool(frame => {
			if (frame.stream === 1) {
				throw new Error('Synthetic send failure');
			}
			sent.push(frame.stream);
			pool.dispose();
		}, 8));
		const streams = [1, 2, 3].map(id => pool.open(id));
		await Promise.all(streams.flatMap(stream => [assert.rejects(stream.write(bytes(9))), assert.rejects(stream.drain())]));
		assert.deepStrictEqual(sent, [2]);
	});
});
