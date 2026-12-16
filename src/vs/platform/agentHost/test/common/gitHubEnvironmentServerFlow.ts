/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DeferredPromise } from '../../../../base/common/async.js';
import type { VSBuffer } from '../../../../base/common/buffer.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ChunkStream } from '../../../../base/parts/ipc/common/ipc.net.js';

const maxFrameBytes = 16 * 1024;
const maxStreamBytes = 1024 * 1024;
const maxTotalBytes = 4 * maxStreamBytes;
const maxWrites = 1024;
const maxStreams = 64;

interface IWrite {
	readonly end: number;
	readonly bytes: number;
	drained?: DeferredPromise<void>;
}

interface IStream {
	readonly pending: ChunkStream;
	readonly writes: IWrite[];
	sent: number;
	consumed: number;
	reserved: number;
}

/** In-memory fixture. Only open a stream once the synthetic peer is ready. */
export class ServerFlow extends Disposable {
	private readonly streams = new Map<number, IStream | Error>();
	private reserved = 0;
	private scheduled = false;

	constructor(
		private readonly send: (frame: { readonly stream: number; readonly offset: number; readonly data: VSBuffer }) => void,
		private readonly windowBytes: number,
	) {
		if (!Number.isSafeInteger(windowBytes) || windowBytes <= 0) {
			throw new RangeError('Invalid stream window');
		}
		super();
	}

	open(stream: number): void {
		if (this._store.isDisposed || !Number.isSafeInteger(stream) || stream < 0 || this.streams.has(stream) || this.streams.size >= maxStreams) {
			throw new Error('Cannot open stream');
		}
		this.streams.set(stream, { pending: new ChunkStream(), writes: [], sent: 0, consumed: 0, reserved: 0 });
	}

	private getStream(stream: number): IStream {
		const state = this.streams.get(stream);
		if (!state || state instanceof Error) {
			throw state ?? new Error('Stream is not ready');
		}
		return state;
	}

	write(stream: number, data: VSBuffer): void {
		const state = this.getStream(stream);
		const bytes = data.byteLength;
		if (!bytes) {
			return;
		}
		const end = state.sent + state.pending.byteLength + bytes;
		if (!Number.isSafeInteger(end) || state.writes.length >= maxWrites || state.reserved + bytes > maxStreamBytes || this.reserved + bytes > maxTotalBytes) {
			throw new RangeError('Stream write capacity exceeded');
		}
		// Own only the submitted bytes, even if the caller reuses a much larger backing buffer.
		state.pending.acceptChunk(data.clone());
		state.writes.push({ end, bytes });
		state.reserved += bytes;
		this.reserved += bytes;
		this.schedule();
	}

	credit(stream: number, consumedBytes: number): void {
		const state = this.getStream(stream);
		if (!Number.isSafeInteger(consumedBytes) || consumedBytes < state.consumed || consumedBytes > state.sent) {
			const error = new RangeError('Invalid stream credit');
			this.fail(stream, state, error);
			throw error;
		}
		if (consumedBytes === state.consumed) {
			return;
		}
		state.consumed = consumedBytes;
		// A partial read may still retain the entire write's backing buffer.
		while (state.writes.length && state.writes[0].end <= consumedBytes) {
			const write = state.writes.shift()!;
			state.reserved -= write.bytes;
			this.reserved -= write.bytes;
			write.drained?.complete();
		}
		if (state.pending.byteLength) {
			this.schedule();
		}
	}

	/** Wait for consumption through the last write at the time of this call. */
	async drain(stream: number): Promise<void> {
		const last = this.getStream(stream).writes.at(-1);
		if (last) {
			last.drained ??= new DeferredPromise<void>();
			await last.drained.p;
		}
	}

	private schedule(): void {
		if (this.scheduled) {
			return;
		}
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			// One frame per stream per round. A synchronous consumer can close another stream mid-round.
			for (const [stream, state] of [...this.streams]) {
				if (state instanceof Error || this.streams.get(stream) !== state) {
					continue;
				}
				const offset = state.sent;
				const bytes = Math.min(maxFrameBytes, state.pending.byteLength, this.windowBytes - (offset - state.consumed));
				if (!bytes) {
					continue;
				}
				const data = state.pending.read(bytes);
				state.sent += bytes;
				try {
					this.send({ stream, offset, data });
				} catch (error) {
					this.fail(stream, state, error instanceof Error ? error : new Error('Stream send failed'));
					continue;
				}
				if (state.pending.byteLength && state.sent - state.consumed < this.windowBytes) {
					this.schedule();
				}
			}
		});
	}

	private fail(stream: number, state: IStream, error: Error): void {
		if (this.streams.get(stream) !== state) {
			return;
		}
		this.streams.set(stream, error);
		this.reserved -= state.reserved;
		for (const write of state.writes) {
			write.drained?.error(error);
		}
	}

	close(stream: number): void {
		const state = this.streams.get(stream);
		if (state && !(state instanceof Error)) {
			this.fail(stream, state, new Error('Stream closed'));
		}
		this.streams.delete(stream);
	}

	override dispose(): void {
		for (const stream of this.streams.keys()) {
			this.close(stream);
		}
		super.dispose();
	}
}
