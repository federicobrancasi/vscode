/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { promises as fs } from 'fs';
import { createServer, type Socket } from 'net';
import { homedir, tmpdir } from 'os';
import { DeferredPromise, raceTimeout } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { join } from '../../../../base/common/path.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { MissionControlServerSupervisor, type IMissionControlServerIdentity, type IMissionControlServerProvisioning } from '../../node/missionControl/missionControlServerSupervisor.js';

const identity: IMissionControlServerIdentity = {
	commit: 'a'.repeat(40), quality: 'fixture', platform: process.platform, architecture: process.arch, provenance: 'test-only',
};

// The fixture listens only on the generated IPC path. It reports isolation checks, not the token or the environment.
const fixture = `
	const fs = require('node:fs');
	const http = require('node:http');
	const path = require('node:path');
	const option = key => process.argv.find(arg => arg.startsWith('--' + key + '=')).slice(key.length + 3);
	const socket = option('socket-path');
	const tokenFile = option('connection-token-file');
	const run = path.dirname(tokenFile);
	const token = fs.readFileSync(tokenFile, 'utf8');
	const mode = fs.readFileSync('mode', 'utf8');
	fs.writeFileSync('run', run);
	if (mode === 'exit') { process.exit(1); }
	if (mode === 'shared') { fs.chmodSync(run, 0o710); }
	if (mode === 'ignoreTerm') { process.on('SIGTERM', () => {}); }
	if (mode === 'descendant') {
		// Holds a connection to the test until it is gone.
		require('node:child_process').spawn(process.execPath, ['-e', 'require("node:net").connect(process.argv[1]); setTimeout(() => {}, 10000)', path.resolve('descendant.sock')], { stdio: 'ignore' });
	}
	const isolated = (fs.statSync(run).mode & 0o077) === 0 && (fs.statSync(tokenFile).mode & 0o077) === 0
		&& token && !process.argv.join(' ').includes(token) && !Object.values(process.env).includes(token)
		&& process.env.HOME === path.join(run, 'home') && process.env.TMPDIR === run
		&& option('server-data-dir') === path.join(run, 'server') && option('extensions-dir') === path.join(run, 'extensions')
		&& process.argv.includes('--enable-remote-auto-shutdown') && option('reconnection-grace-time') === '900'
		&& !Object.keys(process.env).some(name => /^(VSCODE_|GITHUB_|GH_|NODE_OPTIONS)/.test(name));
	const server = http.createServer((request, response) => {
		if (mode === 'exitDuringProbe' || request.url === '/exit') { process.exit(1); }
		response.writeHead(isolated && mode !== 'anonymous' ? 403 : 200);
		response.end();
	});
	server.listen(socket, () => console.log('Extension host agent listening on ' + socket));
`;

suite('MissionControlServerSupervisor', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const unixTest = process.platform === 'win32' ? test.skip : test;
	let root: string;

	setup(async () => {
		root = await fs.mkdtemp(join(tmpdir(), 'vsc-supervisor-'));
		await fs.mkdir(join(root, 'out'));
		await fs.writeFile(join(root, 'out', 'server-main.js'), fixture);
		await fs.writeFile(join(root, 'mode'), 'normal');
	});

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	function supervisor(overrides: Partial<IMissionControlServerProvisioning> = {}): MissionControlServerSupervisor {
		return new MissionControlServerSupervisor({
			artifact: { root, nodePath: process.execPath },
			expected: identity,
			verifyArtifact: async () => identity,
			...overrides,
		});
	}

	const getRun = () => fs.readFile(join(root, 'run'), 'utf8');
	const notFound = { code: 'ENOENT' };
	const rejected = { message: 'Unable to start a verified private VS Code Server' };

	async function expectRefusal(candidate: MissionControlServerSupervisor): Promise<void> {
		await assert.rejects(async () => {
			const session = await candidate.start(CancellationToken.None);
			await session.stop();
		}, rejected);
	}

	unixTest('refuses absent, mismatched, incomplete or non-host evidence before launching', async () => {
		await expectRefusal(supervisor({ verifyArtifact: async () => undefined }));
		await expectRefusal(supervisor({ verifyArtifact: async () => { throw new Error('Sensitive verifier detail'); } }));
		for (const key of ['commit', 'quality', 'platform', 'architecture', 'provenance'] as const) {
			await expectRefusal(supervisor({ verifyArtifact: async () => ({ ...identity, [key]: key === 'commit' ? 'b'.repeat(40) : 'other' }) }));
		}
		for (const changes of [{ commit: 'a'.repeat(7) }, { quality: '' }, { platform: 'other' }, { architecture: 'other' }, { provenance: '  ' }]) {
			const expected = { ...identity, ...changes };
			await expectRefusal(supervisor({ expected, verifyArtifact: async () => expected }));
		}
		await assert.rejects(getRun(), notFound);
	});

	(process.platform === 'win32' ? test : test.skip)('does not start on Windows without independent ACL evidence', async () => {
		await expectRefusal(supervisor());
		await expectRefusal(supervisor({ verifyWindowsAcl: async () => false }));
		await assert.rejects(getRun(), notFound);
	});

	unixTest('cancellation does not wait for a pending verifier or launch on late approval', async () => {
		const source = store.add(new CancellationTokenSource());
		const pending = new DeferredPromise<IMissionControlServerIdentity>();
		const result = supervisor({ verifyArtifact: () => pending.p }).start(source.token);
		source.cancel();
		await assert.rejects(result, isCancellationError);
		await pending.complete(identity);
		await assert.rejects(getRun(), notFound);
	});

	unixTest('cleans up an early exit, non-private socket directory or unauthenticated server before rejecting', async function () {
		this.timeout(10_000);
		for (const mode of ['exit', 'exitDuringProbe', 'shared', 'anonymous']) {
			await fs.writeFile(join(root, 'mode'), mode);
			await expectRefusal(supervisor());
			await assert.rejects(fs.stat(await getRun()), notFound);
		}
	});

	unixTest('stop ends the server\'s descendants, which the server would otherwise orphan', async function () {
		this.timeout(10_000);
		const connection = new DeferredPromise<Socket>();
		const listener = createServer(socket => {
			socket.on('error', () => { });
			connection.complete(socket);
		});
		await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(join(root, 'descendant.sock'), resolve));
		try {
			await fs.writeFile(join(root, 'mode'), 'descendant');
			const session = store.add(await supervisor().start(CancellationToken.None));
			const socket = await connection.p;
			const gone = new Promise<boolean>(resolve => socket.once('close', () => resolve(true)));
			await session.stop();
			assert.strictEqual(await raceTimeout(gone, 5_000), true);
		} finally {
			connection.value?.destroy();
			await new Promise(resolve => listener.close(resolve));
		}
	});

	unixTest('rotates private state, withdraws streams immediately and confirms exit even when SIGTERM is ignored', async function () {
		this.timeout(10_000);
		const candidate = supervisor();
		const events = store.add(new DisposableStore());
		const source = store.add(new CancellationTokenSource());
		await fs.writeFile(join(root, 'mode'), 'ignoreTerm');
		const first = store.add(await candidate.start(source.token));
		const exited = Event.toPromise(first.onDidExit, events);
		const run = await getRun();
		try {
			await assert.rejects(fs.stat(join(run, 'server.auth')), notFound);
			if (process.platform === 'darwin') {
				assert.strictEqual(await fs.readlink(join(run, 'home', 'Library', 'Keychains')), join(homedir(), 'Library', 'Keychains'));
			}
			const stream = store.add(await first.server.openStream(CancellationToken.None));
			const read = stream.read();
			source.cancel();
			assert.strictEqual(await read, undefined);
			await assert.rejects(first.server.openStream(CancellationToken.None), isCancellationError);
		} finally {
			await Promise.all([first.stop(), first.stop(), exited]);
		}
		await assert.rejects(fs.stat(run), notFound);

		await fs.writeFile(join(root, 'mode'), 'normal');
		const second = store.add(await candidate.start(CancellationToken.None));
		try {
			assert.ok(first.server.connectionToken !== second.server.connectionToken && run !== await getRun());
			const crashed = Event.toPromise(second.onDidExit, events);
			const stream = store.add(await second.server.openStream(CancellationToken.None));
			await stream.write(VSBuffer.fromString('GET /exit HTTP/1.0\r\n\r\n'));
			await crashed;
			await assert.rejects(second.server.openStream(CancellationToken.None), isCancellationError);
		} finally {
			await second.stop();
		}
		await assert.rejects(fs.stat(await getRun()), notFound);
	});
});
