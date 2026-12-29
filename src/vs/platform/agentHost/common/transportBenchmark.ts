/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DeferredPromise, disposableTimeout } from '../../../base/common/async.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Disposable, type DisposableStore } from '../../../base/common/lifecycle.js';
import { generateUuid, isUUID } from '../../../base/common/uuid.js';
import { isFrameObject, readGitHubEnvironmentServerFrame, type GitHubEnvironmentStreamFrame } from './gitHubEnvironmentServerProtocol.js';
import { GitHubEnvironmentStreamPool } from './gitHubEnvironmentServerStream.js';

export type BenchmarkIngress = 'missionControl' | 'external';
export type BenchmarkRequest = { kind: 'identify' } | { kind: 'upload' | 'download' | 'duplex'; bytes: number; instance: string };
type Result = { kind: 'complete'; instance: string; ingress: BenchmarkIngress };
export type BenchmarkFrame = { binding: string } & (BenchmarkRequest | Result | GitHubEnvironmentStreamFrame);
type Send = (frame: BenchmarkFrame) => void;

function isRequest(value: unknown): value is BenchmarkRequest {
	return isFrameObject(value) && (value.kind === 'identify' ||
		((value.kind === 'upload' || value.kind === 'download' || value.kind === 'duplex')
			&& typeof value.instance === 'string' && isUUID(value.instance)
			&& typeof value.bytes === 'number' && [4096, 16384, 65536, 524288, 1048576, 4194304].includes(value.bytes)));
}

// Generate independent, reproducible bytes at both ends. Never send received data back.
function payload(size: number, seed: number): VSBuffer {
	const bytes = VSBuffer.alloc(size);
	for (let i = 0; i < size; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		bytes.buffer[i] = seed >>> 24;
	}
	return bytes;
}

/** One synthetic transfer over the resolver's real stream framing and consumption window, without a server binding. */
export class TransportBenchmarkRun extends Disposable {
	private readonly _pool = this._register(new GitHubEnvironmentStreamPool(frame => this._send({ binding: this.binding, ...frame })));
	private _reply?: DeferredPromise<Result>;

	constructor(readonly binding: string, private readonly _send: Send, timeoutMs = 60_000) {
		super();
		this._register(disposableTimeout(() => {
			this._reply?.error(new Error('Transport benchmark timed out'));
			this.dispose();
		}, timeoutMs));
	}

	receive(value: unknown): void {
		if (!isFrameObject(value) || value.binding !== this.binding || this._store.isDisposed) {
			return;
		}
		if (this._reply && value.kind === 'complete' && typeof value.instance === 'string' && isUUID(value.instance) && (value.ingress === 'missionControl' || value.ingress === 'external')) {
			this._reply.complete({ kind: 'complete', instance: value.instance, ingress: value.ingress });
			return;
		}
		const frame = readGitHubEnvironmentServerFrame(value);
		if (!frame || (frame.kind !== 'data' && frame.kind !== 'credit' && frame.kind !== 'end' && frame.kind !== 'reset') || frame.stream !== 1 || !this._pool.receive(frame)) {
			this.dispose();
		}
	}

	async measure(request: BenchmarkRequest, ingress: BenchmarkIngress): Promise<Result> {
		if (!isRequest(request) || this._store.isDisposed) {
			throw new Error('Invalid benchmark workload');
		}
		this._reply = new DeferredPromise<Result>();
		const start = async () => {
			this._send(request.kind === 'identify' ? { kind: 'identify', binding: this.binding } : {
				kind: request.kind, binding: this.binding, instance: request.instance, bytes: request.bytes,
			});
			await this.transfer(request, false);
		};
		const [reply] = await Promise.all([this._reply.p, start()]);
		if (reply.ingress !== ingress || (request.kind !== 'identify' && request.instance !== reply.instance)) {
			throw new Error('Benchmark route or Agent Host changed');
		}
		return reply;
	}

	async transfer(request: BenchmarkRequest, host: boolean): Promise<void> {
		if (request.kind === 'identify') {
			return;
		}
		const upload = payload(request.kind === 'download' ? 0 : request.bytes, 123);
		const download = payload(request.kind === 'upload' ? 0 : request.bytes, 456);
		const stream = this._pool.open(1);
		const expected = host ? upload : download;
		const read = async () => {
			let offset = 0;
			for (let chunk; (chunk = await stream.read());) {
				if (!chunk.equals(expected.slice(offset, offset + chunk.byteLength))) {
					throw new Error('Benchmark data mismatch');
				}
				offset += chunk.byteLength;
			}
			if (offset !== expected.byteLength) {
				throw new Error('Incomplete benchmark transfer');
			}
		};
		const write = async () => {
			await stream.write(host ? download : upload);
			await stream.end();
		};
		await Promise.all([read(), write()]);
	}

	override dispose(): void {
		this._reply?.error(new CancellationError());
		if (!this._store.isDisposed && this._pool.has(1)) {
			this._pool.reset(1);
		}
		super.dispose();
	}
}

/** One opt-in host process across both listeners. The external endpoint is not itself evidence of a Dev Tunnel. */
export class TransportBenchmarkHost {
	private readonly _instance = generateUuid();
	private _remaining = 2048 * 1024 * 1024;
	private _active?: { owner: DisposableStore; run: TransportBenchmarkRun };

	async receive(owner: DisposableStore, ingress: BenchmarkIngress, value: unknown, send: Send): Promise<void> {
		if (owner.isDisposed || !isFrameObject(value) || typeof value.binding !== 'string' || !isUUID(value.binding)) {
			return;
		}
		const binding = value.binding;
		if (this._active?.owner === owner && this._active.run.binding === binding) {
			this._active.run.receive(value);
			return;
		}
		if (!isRequest(value)) {
			return;
		}
		const complete = () => send({ binding, kind: 'complete', instance: this._instance, ingress });
		if (value.kind === 'identify') {
			complete();
			return;
		}
		const cost = value.bytes * (value.kind === 'duplex' ? 2 : 1);
		if (this._active || value.instance !== this._instance || cost > this._remaining) {
			send({ binding, kind: 'reset', stream: 1 });
			return;
		}
		this._remaining -= cost;
		const run = owner.add(new TransportBenchmarkRun(binding, send));
		this._active = { owner, run };
		try {
			await run.transfer(value, true);
			complete();
		} finally {
			this._active = undefined;
			owner.delete(run);
		}
	}
}
