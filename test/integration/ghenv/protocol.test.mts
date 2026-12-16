/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { fixtureProtocol } from './protocol.mjs';

test('an old, passive or unapproved fixture cannot open the server', async t => {
	for (const flags of [{ version: 0 }, { passive: true }, { authenticated: false }]) {
		const store = new DisposableStore();
		t.after(() => store.dispose());
		let starts = 0;
		const connect = fixtureProtocol(async () => ++starts, store, { version: 1, authenticated: true, passive: false, ...flags });
		if (flags.version === 0) {
			await assert.rejects(connect, /Unsupported fixture/);
		} else {
			const request = await connect;
			await assert.rejects(request('open'));
		}
		assert.equal(starts, 0);
	}
});

test('revoking a fixture while a stream is opening releases the late handle', async t => {
	const store = new DisposableStore();
	t.after(() => store.dispose());
	const lane = { version: 1, authenticated: true, passive: false };
	const started = new DeferredPromise<void>();
	const handle = new DeferredPromise<number>();
	const closed: number[] = [];
	const request = await fixtureProtocol(async (command, id) => {
		if (command === 'open') {
			started.complete();
			return handle.p;
		}
		assert.strictEqual(command, 'close');
		assert.ok(typeof id === 'number');
		closed.push(id);
		return undefined;
	}, store, lane);
	const opening = request('open');
	await started.p;
	lane.authenticated = false;
	handle.complete(7);
	await assert.rejects(opening);
	assert.deepStrictEqual(closed, [7]);
});

test('a large write crosses the actual AHP pair in bounded chunks without loss', async t => {
	const store = new DisposableStore();
	t.after(() => store.dispose());
	const received: VSBuffer[] = [];
	const request = await fixtureProtocol(async (command, arg) => {
		assert.equal(command, 'write');
		assert.ok(Array.isArray(arg));
		received.push(arg[1]);
	}, store);
	const bytes = VSBuffer.wrap(Uint8Array.from({ length: 5 * 1024 * 1024 + 1 }, (_, i) => i % 251));
	await request('write', [1, bytes]);
	assert.ok(received.every(data => data.byteLength <= 256 * 1024));
	assert.deepStrictEqual(VSBuffer.concat(received).buffer, bytes.buffer);
});
