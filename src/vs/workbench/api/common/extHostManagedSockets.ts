/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExtHostManagedSocketsShape, MainContext, MainThreadManagedSocketsShape } from './extHost.protocol.js';
import { createDecorator } from '../../../platform/instantiation/common/instantiation.js';
import * as vscode from 'vscode';
import { onUnexpectedExternalError } from '../../../base/common/errors.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { IExtHostRpcService } from './extHostRpcService.js';
import { VSBuffer } from '../../../base/common/buffer.js';

export interface IExtHostManagedSockets extends ExtHostManagedSocketsShape, IDisposable {
	setFactory(socketFactoryId: number, makeConnection: () => Thenable<vscode.ManagedMessagePassing>): void;
	/**
	 * Opens a managed connection in-process using the currently registered
	 * factory. Used by consumers that live inside the extension host (e.g. the
	 * browser tunnel proxy). There is only ever one active remote per window, so
	 * the latest factory is the correct one to dial; this avoids depending on a
	 * factory id that can lag connection-data updates by a renderer round-trip.
	 *
	 * The caller owns the returned connection. The promise rejects when no
	 * factory is registered, or when the factory is replaced or the service is
	 * disposed before the connection is made; a connection that arrives late is
	 * ended instead of returned.
	 */
	makeConnection(): Promise<vscode.ManagedMessagePassing>;
	readonly _serviceBrand: undefined;
}

export const IExtHostManagedSockets = createDecorator<IExtHostManagedSockets>('IExtHostManagedSockets');

export class ExtHostManagedSockets implements IExtHostManagedSockets {
	declare readonly _serviceBrand: undefined;

	private readonly _proxy: MainThreadManagedSocketsShape;
	private _remoteSocketIdCounter = 0;
	private _factory: ManagedSocketFactory | null = null;
	private readonly _managedRemoteSockets: Map<number, ManagedSocket> = new Map();
	private _isDisposed = false;

	constructor(
		@IExtHostRpcService extHostRpc: IExtHostRpcService,
	) {
		this._proxy = extHostRpc.getProxy(MainContext.MainThreadManagedSockets);
	}

	setFactory(socketFactoryId: number, makeConnection: () => Thenable<vscode.ManagedMessagePassing>): void {
		if (this._isDisposed) {
			return;
		}

		this._clearFactory();

		this._factory = new ManagedSocketFactory(socketFactoryId, makeConnection);
		this._proxy.$registerSocketFactory(this._factory.socketFactoryId);
	}

	async makeConnection(): Promise<vscode.ManagedMessagePassing> {
		const factory = this._factory;
		if (!factory) {
			throw new Error('No managed socket factory registered');
		}
		return this._connect(factory);
	}

	async $openRemoteSocket(socketFactoryId: number): Promise<number> {
		const factory = this._factory;
		if (!factory || factory.socketFactoryId !== socketFactoryId) {
			throw new Error(`No socket factory with id ${socketFactoryId}`);
		}

		const id = (++this._remoteSocketIdCounter);
		const socket = await this._connect(factory);
		const disposable = new DisposableStore();
		const managedSocket = new ManagedSocket(id, socket, disposable);
		this._managedRemoteSockets.set(id, managedSocket);

		disposable.add(toDisposable(() => this._managedRemoteSockets.delete(id)));
		disposable.add(socket.onDidEnd(() => {
			this._proxy.$onDidManagedSocketEnd(id);
			managedSocket.dispose();
		}));
		disposable.add(socket.onDidClose(e => {
			this._proxy.$onDidManagedSocketClose(id, e?.stack ?? e?.message);
			managedSocket.dispose();
		}));
		disposable.add(socket.onDidReceiveMessage(e => this._proxy.$onDidManagedSocketHaveData(id, VSBuffer.wrap(e))));

		return id;
	}

	$remoteSocketWrite(socketId: number, buffer: VSBuffer): void {
		this._managedRemoteSockets.get(socketId)?.actual.send(buffer.buffer);
	}

	$remoteSocketEnd(socketId: number): void {
		const socket = this._managedRemoteSockets.get(socketId);
		if (socket) {
			socket.actual.end();
			socket.dispose();
		}
	}

	async $remoteSocketDrain(socketId: number): Promise<void> {
		await this._managedRemoteSockets.get(socketId)?.actual.drain?.();
	}

	dispose(): void {
		if (this._isDisposed) {
			return;
		}
		this._isDisposed = true;
		this._clearFactory();
	}

	private async _connect(factory: ManagedSocketFactory): Promise<vscode.ManagedMessagePassing> {
		const socket = await factory.makeConnection();
		if (this._factory !== factory) {
			// The factory was replaced or the service was disposed while connecting.
			// Nobody can use the connection anymore, so release it.
			endSocket(socket);
			throw new Error(`Socket factory with id ${factory.socketFactoryId} is no longer active`);
		}
		return socket;
	}

	/**
	 * Terminates all sockets of the current factory and unregisters it.
	 */
	private _clearFactory(): void {
		for (const socket of [...this._managedRemoteSockets.values()]) {
			// Dispose first, which removes the socket from the map and its listeners,
			// so that events which `end()` emits are not forwarded as well
			socket.dispose();
			endSocket(socket.actual);
			this._proxy.$onDidManagedSocketClose(socket.socketId, undefined);
		}

		if (this._factory) {
			this._proxy.$unregisterSocketFactory(this._factory.socketFactoryId);
			this._factory = null;
		}
	}
}

function endSocket(socket: vscode.ManagedMessagePassing): void {
	try {
		socket.end();
	} catch (err) {
		onUnexpectedExternalError(err);
	}
}

class ManagedSocketFactory {
	constructor(
		public readonly socketFactoryId: number,
		public readonly makeConnection: () => Thenable<vscode.ManagedMessagePassing>,
	) { }
}

class ManagedSocket extends Disposable {
	constructor(
		public readonly socketId: number,
		public readonly actual: vscode.ManagedMessagePassing,
		disposer: DisposableStore,
	) {
		super();
		this._register(disposer);
	}
}
