/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import type * as vscode from 'vscode';
import { DeferredPromise } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { MainThreadManagedSocketsShape } from '../../common/extHost.protocol.js';
import { ExtHostManagedSockets } from '../../common/extHostManagedSockets.js';
import { SingleProxyRPCProtocol } from '../common/testRPCProtocol.js';

class TestMainThreadManagedSockets extends mock<MainThreadManagedSocketsShape>() {
	readonly calls: string[] = [];

	override async $registerSocketFactory(socketFactoryId: number): Promise<void> {
		this.calls.push(`register ${socketFactoryId}`);
	}

	override async $unregisterSocketFactory(socketFactoryId: number): Promise<void> {
		this.calls.push(`unregister ${socketFactoryId}`);
	}

	override $onDidManagedSocketHaveData(socketId: number, data: VSBuffer): void {
		this.calls.push(`data ${socketId} ${data.toString()}`);
	}

	override $onDidManagedSocketClose(socketId: number, error: string | undefined): void {
		this.calls.push(error ? `close ${socketId} ${error}` : `close ${socketId}`);
	}

	override $onDidManagedSocketEnd(socketId: number): void {
		this.calls.push(`end ${socketId}`);
	}
}

class TestMessagePassing extends Disposable implements vscode.ManagedMessagePassing {
	private readonly _onDidReceiveMessage = this._register(new Emitter<Uint8Array>());
	readonly onDidReceiveMessage = this._onDidReceiveMessage.event;
	private readonly _onDidClose = this._register(new Emitter<Error | undefined>());
	readonly onDidClose = this._onDidClose.event;
	private readonly _onDidEnd = this._register(new Emitter<void>());
	readonly onDidEnd = this._onDidEnd.event;

	readonly sent: string[] = [];
	ended = false;

	readonly send = (data: Uint8Array) => {
		this.sent.push(VSBuffer.wrap(data).toString());
	};

	// Like real transports, ending the connection also closes it.
	readonly end = () => {
		this.ended = true;
		this._onDidClose.fire(undefined);
	};

	receive(data: string): void {
		this._onDidReceiveMessage.fire(VSBuffer.fromString(data).buffer);
	}
}

suite('ExtHostManagedSockets', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let mainThread: TestMainThreadManagedSockets;
	let sockets: ExtHostManagedSockets;

	setup(() => {
		mainThread = new TestMainThreadManagedSockets();
		sockets = store.add(new ExtHostManagedSockets(SingleProxyRPCProtocol(mainThread)));
	});

	test('sockets of the same factory are independent', async () => {
		const first = store.add(new TestMessagePassing());
		const second = store.add(new TestMessagePassing());
		const connections = [first, second];
		sockets.setFactory(1, async () => connections.shift()!);
		const firstId = await sockets.$openRemoteSocket(1);
		const secondId = await sockets.$openRemoteSocket(1);

		first.receive('a');
		second.receive('b');
		sockets.$remoteSocketEnd(firstId);
		sockets.$remoteSocketWrite(firstId, VSBuffer.fromString('dropped'));
		sockets.$remoteSocketWrite(secondId, VSBuffer.fromString('c'));

		assert.deepStrictEqual({
			calls: mainThread.calls,
			first: { ended: first.ended, sent: first.sent },
			second: { ended: second.ended, sent: second.sent },
		}, {
			calls: ['register 1', 'data 1 a', 'data 2 b', 'close 1'],
			first: { ended: true, sent: [] },
			second: { ended: false, sent: ['c'] },
		});
	});

	test('replacing the factory ends its sockets and tells the main thread once', async () => {
		const oldSocket = store.add(new TestMessagePassing());
		const newSocket = store.add(new TestMessagePassing());
		sockets.setFactory(1, async () => oldSocket);
		const oldId = await sockets.$openRemoteSocket(1);

		sockets.setFactory(2, async () => newSocket);
		oldSocket.receive('late');
		sockets.$remoteSocketWrite(oldId, VSBuffer.fromString('dropped'));
		await assert.rejects(sockets.$openRemoteSocket(1), /No socket factory with id 1/);
		const newId = await sockets.$openRemoteSocket(2);
		sockets.$remoteSocketWrite(newId, VSBuffer.fromString('hello'));

		assert.deepStrictEqual({
			calls: mainThread.calls,
			oldSocket: { ended: oldSocket.ended, sent: oldSocket.sent },
			newSocket: { ended: newSocket.ended, sent: newSocket.sent },
		}, {
			calls: ['register 1', 'close 1', 'unregister 1', 'register 2'],
			oldSocket: { ended: true, sent: [] },
			newSocket: { ended: false, sent: ['hello'] },
		});
	});

	test('opens that complete after the factory was replaced are rejected and ended', async () => {
		const remoteConnection = new DeferredPromise<vscode.ManagedMessagePassing>();
		const inProcessConnection = new DeferredPromise<vscode.ManagedMessagePassing>();
		const connections = [remoteConnection, inProcessConnection];
		sockets.setFactory(1, () => connections.shift()!.p);
		const remoteOpen = sockets.$openRemoteSocket(1);
		const inProcessOpen = sockets.makeConnection();

		sockets.setFactory(2, async () => store.add(new TestMessagePassing()));
		const remoteSocket = store.add(new TestMessagePassing());
		const inProcessSocket = store.add(new TestMessagePassing());
		remoteConnection.complete(remoteSocket);
		inProcessConnection.complete(inProcessSocket);
		await assert.rejects(remoteOpen, /no longer active/);
		await assert.rejects(inProcessOpen, /no longer active/);
		remoteSocket.receive('late');

		assert.deepStrictEqual({
			calls: mainThread.calls,
			ended: [remoteSocket.ended, inProcessSocket.ended],
		}, {
			calls: ['register 1', 'unregister 1', 'register 2'],
			ended: [true, true],
		});
	});

	test('disposing in the microtask after a dial completes cannot strand a socket', async () => {
		const connection = new DeferredPromise<vscode.ManagedMessagePassing>();
		const socket = store.add(new TestMessagePassing());
		sockets.setFactory(1, () => connection.p);
		const opening = sockets.$openRemoteSocket(1);
		await connection.complete(socket);
		sockets.dispose();
		sockets.$remoteSocketWrite(await opening, VSBuffer.fromString('late'));
		socket.receive('late');
		assert.deepStrictEqual({ ended: socket.ended, sent: socket.sent, calls: mainThread.calls }, {
			ended: true, sent: [], calls: ['register 1', 'close 1', 'unregister 1'],
		});
	});

	test('dispose ends sockets, unregisters the factory and rejects pending and later opens', async () => {
		const openSocket = store.add(new TestMessagePassing());
		const lateSocket = store.add(new TestMessagePassing());
		const lateConnection = new DeferredPromise<vscode.ManagedMessagePassing>();
		const connections = [Promise.resolve(openSocket), lateConnection.p];
		sockets.setFactory(1, () => connections.shift()!);
		await sockets.$openRemoteSocket(1);
		const pendingOpen = sockets.$openRemoteSocket(1);

		sockets.dispose();
		lateConnection.complete(lateSocket);
		await assert.rejects(pendingOpen, /no longer active/);
		sockets.setFactory(2, async () => store.add(new TestMessagePassing()));
		await assert.rejects(sockets.$openRemoteSocket(2), /No socket factory with id 2/);
		await assert.rejects(sockets.makeConnection(), /No managed socket factory registered/);

		assert.deepStrictEqual({
			calls: mainThread.calls,
			ended: [openSocket.ended, lateSocket.ended],
		}, {
			calls: ['register 1', 'close 1', 'unregister 1'],
			ended: [true, true],
		});
	});
});
