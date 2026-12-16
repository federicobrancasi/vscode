/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { Server as ElectronServer } from '../../../src/vs/base/parts/ipc/electron-main/ipc.electron.js';
import { createEndpoint } from './endpoint.mjs';

export class Server extends ElectronServer {
	private readonly resources = new DisposableStore();

	constructor() {
		super();
		const invoke = createEndpoint(this.resources);
		this.registerChannel('ghenv-fixture', {
			async call<T>(_ctx: string, command: string, arg?: number | string | [number, VSBuffer]): Promise<T> {
				return await invoke(command, arg) as T;
			},
			listen() { throw new Error('Fixture events are not supported'); }
		});
	}

	override dispose(): void {
		this.resources.dispose();
		super.dispose();
	}
}
