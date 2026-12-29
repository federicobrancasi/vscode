/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DeferredPromise } from '../../../base/common/async.js';
import { decodeBase64, encodeBase64, VSBuffer } from '../../../base/common/buffer.js';
import { Disposable, type IDisposable } from '../../../base/common/lifecycle.js';
import { localize } from '../../../nls.js';
import { gitHubEnvironmentFrameBytes, gitHubEnvironmentMaxStreams, gitHubEnvironmentWindowBytes, type GitHubEnvironmentStreamFrame } from './gitHubEnvironmentServerProtocol.js';

interface IGitHubEnvironmentServerStream extends IDisposable {
	read(): Promise<VSBuffer | undefined>;
	write(data: VSBuffer): Promise<void>;
	drain(): Promise<void>;
	end(): Promise<void>;
}

// Tiny writes must not fill the shared Mission Control publish queue before the byte window fills.
const maxInFlightFrames = gitHubEnvironmentWindowBytes / gitHubEnvironmentFrameBytes;
const maxIncomingFrames = 1024;

class StreamState {
	readonly frameEnds: number[] = [];
	credit?: DeferredPromise<void>;
	submitted = 0;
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

	constructor(
		private readonly send: (frame: GitHubEnvironmentStreamFrame) => void,
		private readonly windowBytes = gitHubEnvironmentWindowBytes,
	) {
		if (!Number.isSafeInteger(windowBytes) || windowBytes <= 0 || windowBytes > gitHubEnvironmentWindowBytes) {
			throw new RangeError('Invalid stream window');
		}
		super();
	}

	has(id: number): boolean {
		return this.streams.has(id);
	}

	/** One producer per stream. Await write before reusing its buffer or submitting another write. */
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
			dispose: () => this.abort(state, true),
		};
	}

	/** A reset or invalid frame also requires the owner to cancel any pending socket I/O. */
	receive(frame: GitHubEnvironmentStreamFrame): boolean {
		const state = this.streams.get(frame.stream);
		if (!state) {
			return false;
		}
		switch (frame.kind) {
			case 'reset':
				this.abort(state, false);
				break;
			case 'end':
				if (state.receivedEnd) {
					this.reset(state.id);
					break;
				}
				state.receivedEnd = true;
				state.reader?.complete();
				this.finish(state);
				break;
			case 'credit':
				this.credit(state, frame.consumed);
				break;
			case 'data':
				this.accept(state, frame.offset, frame.data);
				break;
		}
		return !state.error;
	}

	private accept(state: StreamState, offset: number, encoded: string): void {
		if (state.receivedEnd || offset !== state.received || state.incoming.length >= maxIncomingFrames ||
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
		if (state.submitted !== state.sent) {
			throw new Error('A stream write is already pending');
		}
		const start = state.sent;
		const end = start + data.byteLength;
		if (!Number.isSafeInteger(end)) {
			throw new RangeError(localize('ghenv.streamFull', "The GitHub Environment connection could not keep up with outgoing data."));
		}
		state.submitted = end;
		while (state.sent < end) {
			// Yield one frame at a time so other streams progress independently, even with synchronous credit.
			await Promise.resolve();
			state.throwIfAborted();
			while (state.frameEnds.length >= maxInFlightFrames || state.sent - state.credited >= this.windowBytes) {
				await (state.credit ??= new DeferredPromise<void>()).p;
				state.throwIfAborted();
			}
			const offset = state.sent;
			state.sent += Math.min(gitHubEnvironmentFrameBytes, end - offset, this.windowBytes - (offset - state.credited));
			state.frameEnds.push(state.sent);
			this.transmit(state, { kind: 'data', stream: state.id, offset, data: encodeBase64(data.slice(offset - start, state.sent - start)) });
			state.throwIfAborted();
		}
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
		while (state.frameEnds.length && state.frameEnds[0] <= consumed) {
			state.frameEnds.shift();
		}
		state.credit?.complete();
		state.credit = undefined;
	}

	private async drain(state: StreamState): Promise<void> {
		state.throwIfAborted();
		const target = state.submitted;
		while (state.credited < target) {
			await (state.credit ??= new DeferredPromise<void>()).p;
			state.throwIfAborted();
		}
	}

	private async end(state: StreamState): Promise<void> {
		await this.drain(state);
		state.throwIfAborted();
		this.transmit(state, { kind: 'end', stream: state.id });
		state.throwIfAborted();
		state.sentEnd = true;
		this.finish(state);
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

	private finish(state: StreamState): void {
		if (state.sentEnd && state.receivedEnd && !state.incoming.length) {
			this.streams.delete(state.id);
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
		state.incoming.length = 0;
		state.error = new Error(localize('ghenv.streamClosed', "The GitHub Environment connection is closed."));
		state.reader?.error(state.error);
		state.credit?.error(state.error);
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
