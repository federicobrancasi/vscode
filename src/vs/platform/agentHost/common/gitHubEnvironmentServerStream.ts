/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DeferredPromise } from '../../../base/common/async.js';
import { decodeBase64, encodeBase64, VSBuffer } from '../../../base/common/buffer.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { ChunkStream } from '../../../base/parts/ipc/common/ipc.net.js';
import { localize } from '../../../nls.js';
import type { IGitHubEnvironmentServerStream } from './agentService.js';
import { gitHubEnvironmentFrameBytes, gitHubEnvironmentMaxStreams, gitHubEnvironmentWindowBytes, type GitHubEnvironmentStreamFrame } from './gitHubEnvironmentServerProtocol.js';

const maxStreamBytes = 1024 * 1024;
const maxTotalBytes = 4 * maxStreamBytes;
const maxQueueLength = 1024;

interface IWrite {
	readonly end: number;
	readonly bytes: number;
	drained?: DeferredPromise<void>;
}

class StreamState {
	pending = new ChunkStream();
	readonly writes: IWrite[] = [];
	reserved = 0;
	sent = 0;
	credited = 0;
	ending?: Promise<void>;
	sentEnd = false;

	readonly incoming: VSBuffer[] = [];
	reader?: DeferredPromise<void>;
	delivered = false;
	received = 0;
	consumed = 0;
	receivedEnd = false;
	error?: Error;

	constructor(readonly id: number) { }

	throwIfAborted(): void {
		if (this.error) {
			throw this.error;
		}
	}
}

/** One pool per admitted binding. Each direction has an independent consumption window. */
export class GitHubEnvironmentStreamPool extends Disposable {
	private readonly streams = new Map<number, StreamState>();
	private reserved = 0;
	private scheduled = false;

	constructor(
		private readonly send: (frame: GitHubEnvironmentStreamFrame) => void,
		private readonly windowBytes: number,
	) {
		if (!Number.isSafeInteger(windowBytes) || windowBytes <= 0 || windowBytes > gitHubEnvironmentWindowBytes) {
			throw new RangeError('Invalid stream window');
		}
		super();
	}

	has(id: number): boolean {
		return this.streams.has(id);
	}

	/** A single producer can submit arbitrary-sized writes while retaining at most one window in this pool. */
	openPipelined(id: number): IGitHubEnvironmentServerStream {
		const stream = this.open(id);
		const state = this.streams.get(id)!;
		let writing = false;
		return {
			...stream,
			write: async data => {
				if (writing) {
					throw new Error('A stream write is already pending');
				}
				writing = true;
				try {
					for (let offset = 0; offset < data.byteLength;) {
						state.throwIfAborted();
						if (state.reserved >= this.windowBytes || state.writes.length >= maxQueueLength) {
							const first = state.writes[0];
							first.drained ??= new DeferredPromise<void>();
							await first.drained.p;
							continue;
						}
						const chunk = data.slice(offset, offset + this.windowBytes - state.reserved);
						await stream.write(chunk);
						offset += chunk.byteLength;
					}
				} finally {
					writing = false;
				}
			}
		};
	}

	open(id: number): IGitHubEnvironmentServerStream {
		if (this._store.isDisposed || !Number.isSafeInteger(id) || id <= 0 || this.has(id) || this.streams.size >= gitHubEnvironmentMaxStreams) {
			throw new Error(localize('ghenv.streamOpen', "Cannot open the GitHub Environment connection."));
		}
		const state = new StreamState(id);
		this.streams.set(id, state);
		return {
			read: () => this.read(state),
			write: data => this.write(state, data),
			drain: () => this.drain(state),
			end: () => state.ending ??= this.end(state),
			dispose: () => this.finish(state, true),
		};
	}

	receive(frame: GitHubEnvironmentStreamFrame): void {
		const state = this.streams.get(frame.stream);
		if (!state) {
			return;
		}
		switch (frame.kind) {
			case 'reset':
				this.abort(state, false);
				return;
			case 'end':
				if (state.receivedEnd) {
					this.reset(state.id);
					return;
				}
				state.receivedEnd = true;
				state.reader?.complete();
				this.finish(state);
				return;
			case 'credit':
				this.credit(state, frame.consumed);
				return;
			case 'data':
				this.accept(state, frame.offset, frame.data);
				return;
		}
	}

	private accept(state: StreamState, offset: number, encoded: string): void {
		if (state.receivedEnd || offset !== state.received || state.incoming.length >= maxQueueLength ||
			typeof encoded !== 'string' || !encoded.length || encoded.length > 4 * Math.ceil(gitHubEnvironmentFrameBytes / 3)) {
			this.reset(state.id);
			return;
		}
		let data: VSBuffer;
		try {
			data = decodeBase64(encoded);
		} catch {
			this.reset(state.id);
			return;
		}
		// The stream count times the receive window bounds aggregate inbound bytes, including the outstanding read.
		const end = offset + data.byteLength;
		if (data.byteLength > gitHubEnvironmentFrameBytes || !Number.isSafeInteger(end) || end - state.consumed > this.windowBytes || encodeBase64(data) !== encoded) {
			this.reset(state.id);
			return;
		}
		state.received = end;
		state.incoming.push(data);
		state.reader?.complete();
	}

	private async read(state: StreamState): Promise<VSBuffer | undefined> {
		state.throwIfAborted();
		if (state.reader) {
			throw new Error('A stream read is already pending');
		}
		// Asking for the next chunk acknowledges the previous socket write, including the one before EOF.
		if (state.delivered) {
			state.delivered = false;
			state.consumed += state.incoming.shift()!.byteLength;
			this.transmit(state, { kind: 'credit', stream: state.id, consumed: state.consumed });
			state.throwIfAborted();
			this.finish(state);
		}
		if (!state.incoming.length && !state.receivedEnd) {
			state.reader = new DeferredPromise<void>();
			try {
				await state.reader.p;
				state.throwIfAborted();
			} finally {
				state.reader = undefined;
			}
		}
		state.delivered = state.incoming.length > 0;
		return state.incoming[0];
	}

	private async write(state: StreamState, data: VSBuffer): Promise<void> {
		state.throwIfAborted();
		if (state.ending || state.sentEnd) {
			throw new Error(localize('ghenv.streamEnded', "The GitHub Environment connection has ended."));
		}
		const bytes = data.byteLength;
		if (!bytes) {
			return;
		}
		const end = state.sent + state.pending.byteLength + bytes;
		if (!Number.isSafeInteger(end) || state.writes.length >= maxQueueLength || state.reserved + bytes > maxStreamBytes || this.reserved + bytes > maxTotalBytes) {
			throw new RangeError(localize('ghenv.streamFull', "The GitHub Environment connection could not keep up with outgoing data."));
		}
		state.pending.acceptChunk(data.clone());
		state.writes.push({ end, bytes });
		state.reserved += bytes;
		this.reserved += bytes;
		this.schedule();
	}

	private credit(state: StreamState, consumed: number): void {
		if (!Number.isSafeInteger(consumed) || consumed < state.credited || consumed > state.sent) {
			this.reset(state.id);
			return;
		}
		if (consumed === state.credited) {
			return;
		}
		state.credited = consumed;
		// A partial write may still retain its entire backing buffer.
		while (state.writes.length && state.writes[0].end <= consumed) {
			const write = state.writes.shift()!;
			state.reserved -= write.bytes;
			this.reserved -= write.bytes;
			write.drained?.complete();
		}
		if (state.pending.byteLength) {
			this.schedule();
		}
	}

	private async drain(state: StreamState): Promise<void> {
		state.throwIfAborted();
		const last = state.writes.at(-1);
		if (last) {
			last.drained ??= new DeferredPromise<void>();
			await last.drained.p;
		}
	}

	private async end(state: StreamState): Promise<void> {
		await this.drain(state);
		state.throwIfAborted();
		if (!state.sentEnd) {
			this.transmit(state, { kind: 'end', stream: state.id });
			state.throwIfAborted();
			state.sentEnd = true;
			this.finish(state);
		}
	}

	private schedule(): void {
		if (this.scheduled) {
			return;
		}
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			// One frame per stream per round. Sending can synchronously close another stream.
			for (const state of [...this.streams.values()]) {
				const offset = state.sent;
				const bytes = Math.min(gitHubEnvironmentFrameBytes, state.pending.byteLength, this.windowBytes - (offset - state.credited));
				if (!bytes) {
					continue;
				}
				const data = encodeBase64(state.pending.read(bytes));
				state.sent += bytes;
				this.transmit(state, { kind: 'data', stream: state.id, offset, data });
				if (state.pending.byteLength && state.sent - state.credited < this.windowBytes) {
					this.schedule();
				}
			}
		});
	}

	private transmit(state: StreamState, frame: GitHubEnvironmentStreamFrame): void {
		try {
			this.send(frame);
		} catch {
			if (frame.kind !== 'reset') {
				this.abort(state, true);
			}
		}
	}

	private finish(state: StreamState, dispose = false): void {
		if (this.streams.get(state.id) !== state) {
			return;
		}
		// A socket owner can dispose after either EOF; otherwise allow the other direction to drain.
		const ended = dispose ? state.sentEnd || state.receivedEnd : state.sentEnd && state.receivedEnd;
		if (ended && !state.writes.length && !state.incoming.length) {
			this.streams.delete(state.id);
			state.sentEnd = true;
			state.receivedEnd = true;
			state.reader?.complete();
		} else if (dispose) {
			this.abort(state, true);
		}
	}

	reset(id: number): void {
		const state = this.streams.get(id);
		if (state) {
			this.abort(state, true);
		}
	}

	private abort(state: StreamState, notify: boolean): void {
		if (this.streams.get(state.id) !== state) {
			return;
		}
		this.streams.delete(state.id);
		this.reserved -= state.reserved;
		state.pending = new ChunkStream();
		state.incoming.length = 0;
		state.error = new Error(localize('ghenv.streamClosed', "The GitHub Environment connection is closed."));
		state.reader?.error(state.error);
		for (const write of state.writes) {
			write.drained?.error(state.error);
		}
		state.writes.length = 0;
		if (notify) {
			this.transmit(state, { kind: 'reset', stream: state.id });
		}
	}

	override dispose(): void {
		super.dispose();
		for (const state of this.streams.values()) {
			this.abort(state, false);
		}
	}
}
