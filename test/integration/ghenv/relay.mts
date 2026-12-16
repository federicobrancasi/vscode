/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { decodeBase64, encodeBase64, VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Disposable } from '../../../src/vs/base/common/lifecycle.js';
import { type IValidator, vLiteral, vNumber, vObj, vString } from '../../../src/vs/base/common/validation.js';
import { DEFAULT_MAX_CHUNK_BYTES, Reassembler } from '../../../src/vs/platform/agentHost/common/webPubSub/chunking.js';
import { buildPublish, parseInbound } from '../../../src/vs/platform/agentHost/common/webPubSub/framing.js';
import { ServerFlow } from '../../../src/vs/platform/agentHost/test/common/gitHubEnvironmentServerFlow.js';

type Direction = 'to-host' | 'to-client';
const dataRecord = vObj({
	jsonrpc: vLiteral('2.0'), method: vLiteral('fixture/data'),
	params: vObj({ stream: vNumber(), offset: vNumber(), data: vString() })
});
const creditRecord = vObj({
	jsonrpc: vLiteral('2.0'), method: vLiteral('fixture/credit'),
	params: vObj({ stream: vNumber(), consumed: vNumber() })
});

interface Receiver {
	consumed: number;
	start: number;
	output?: VSBuffer;
}

/** Synthetic peers only. Each fixture handle has one reader and one serialized writer. */
export class FixtureRelay extends Disposable {
	private readonly lanes = { 'to-host': this.createLane('to-host'), 'to-client': this.createLane('to-client') };
	private records = 0;
	private wireBytes = 0;

	private createLane(direction: Direction) {
		const receivers = new Map<number, Receiver>();
		const reverse = direction === 'to-host' ? 'to-client' : 'to-host';
		const flow = this._register(new ServerFlow(({ stream, offset, data }) => {
			const frame = this.publish(direction, dataRecord, {
				jsonrpc: '2.0', method: 'fixture/data', params: { stream, offset, data: encodeBase64(data) }
			}).params;
			const receiver = receivers.get(stream);
			if (!receiver?.output || frame.stream !== stream || frame.offset !== receiver.consumed) {
				throw new Error('Unexpected fixture stream or offset');
			}
			const bytes = decodeBase64(frame.data);
			if (bytes.byteLength !== data.byteLength) {
				throw new Error('Invalid fixture frame length');
			}
			receiver.output.set(bytes, frame.offset - receiver.start);
			receiver.consumed += bytes.byteLength;

			// Credit follows consumption into the caller's result, not a publish ACK.
			const credit = this.publish(reverse, creditRecord, {
				jsonrpc: '2.0', method: 'fixture/credit', params: { stream, consumed: receiver.consumed }
			}).params;
			if (credit.stream !== stream || credit.consumed !== receiver.consumed) {
				throw new Error('Unexpected fixture credit');
			}
			flow.credit(credit.stream, credit.consumed);
		}, 256 * 1024));
		return { flow, receivers, reassembler: new Reassembler() };
	}

	private publish<T>(direction: Direction, schema: IValidator<T>, payload: NoInfer<T>): T {
		const group = `user.test.env.fixture.client.desktop.${direction}`;
		const generation = direction === 'to-client' ? 1 : undefined;
		const frames = buildPublish({ group, generation, payload, nextAckId: () => ++this.records });
		if (frames.length !== 1 || frames[0].data.kind !== 'message') {
			throw new Error('Unexpected nested fixture chunking');
		}
		const wire = JSON.stringify(frames[0]);
		const size = VSBuffer.fromString(wire).byteLength;
		if (size > DEFAULT_MAX_CHUNK_BYTES) {
			throw new Error('Fixture publish too large');
		}
		this.wireBytes += size;
		const inbound = parseInbound({ ...JSON.parse(wire), type: 'message', from: 'group' }, this.lanes[direction]);
		if (inbound.kind !== 'payload' || inbound.group.lane !== direction || inbound.generation !== generation) {
			throw new Error('Unexpected fixture delivery');
		}
		const result = schema.validate(inbound.payload);
		if (result.error) {
			throw new Error('Invalid fixture notification');
		}
		return result.content;
	}

	async transfer(stream: number, direction: Direction, data: VSBuffer): Promise<VSBuffer> {
		const { flow, receivers } = this.lanes[direction];
		let receiver = receivers.get(stream);
		if (!receiver) {
			flow.open(stream);
			receiver = { consumed: 0, start: 0 };
			receivers.set(stream, receiver);
		}
		if (receiver.output) {
			throw new Error('Concurrent fixture transfer on the same lane');
		}
		try {
			flow.write(stream, data);
			receiver.start = receiver.consumed;
			receiver.output = VSBuffer.alloc(data.byteLength);
			await flow.drain(stream);
			if (receivers.get(stream) !== receiver || receiver.consumed - receiver.start !== data.byteLength) {
				throw new Error('Incomplete fixture transfer');
			}
			return receiver.output;
		} catch (error) {
			if (receivers.get(stream) === receiver) {
				this.close(stream);
			}
			throw error;
		} finally {
			receiver.output = undefined;
		}
	}

	close(stream: number): void {
		for (const lane of Object.values(this.lanes)) {
			lane.flow.close(stream);
			lane.receivers.delete(stream);
		}
	}

	stats(): { records: number; wireBytes: number } {
		return { records: this.records, wireBytes: this.wireBytes };
	}

	override dispose(): void {
		super.dispose();
		for (const lane of Object.values(this.lanes)) {
			lane.receivers.clear();
		}
		this.records = this.wireBytes = 0;
	}
}
