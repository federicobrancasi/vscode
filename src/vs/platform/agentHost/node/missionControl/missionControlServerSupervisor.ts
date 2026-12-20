/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { homedir, tmpdir } from 'os';
import { createInterface } from 'readline';
import { DeferredPromise, raceCancellationError, raceTimeout } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Emitter, type Event } from '../../../../base/common/event.js';
import { DisposableStore, type IDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { isAbsolute, join } from '../../../../base/common/path.js';
import { killTree } from '../../../../base/node/processes.js';
import { createRandomIPCHandle } from '../../../../base/parts/ipc/node/ipc.net.js';
import type { IGitHubEnvironmentServer } from '../../common/agentService.js';
import { gitHubEnvironmentAccessLifetime } from '../../common/gitHubEnvironmentServerProtocol.js';
import { MissionControlServerEndpoint } from './missionControlServerEndpoint.js';

export interface IMissionControlServerSession extends IDisposable {
	readonly server: IGitHubEnvironmentServer;
	readonly onDidExit: Event<void>;
	readonly pid: number;
	stop(): Promise<void>;
}

export interface IMissionControlServerIdentity {
	readonly commit: string;
	readonly quality: string;
	readonly platform: string;
	readonly architecture: string;
	readonly provenance: string;
}

interface IServerArtifact {
	readonly root: string;
	readonly nodePath: string;
	readonly isDevelopment?: boolean;
}

/** Supplied only by trusted local host composition, never by a resolver or a configuration setting. */
export interface IMissionControlServerProvisioning {
	readonly artifact: IServerArtifact;
	readonly expected: IMissionControlServerIdentity;
	/** Authenticate the immutable installation, including its runtime, and return its signed identity or no evidence. */
	verifyArtifact(artifact: IServerArtifact, token: CancellationToken): Promise<IMissionControlServerIdentity | undefined>;
	/** Must establish owner-only access and, for a named pipe, the listening process identity. */
	verifyWindowsAcl?(path: string, kind: 'directory' | 'tokenFile' | 'pipe', token: CancellationToken, pid?: number): Promise<boolean>;
}

const isWindows = process.platform === 'win32';
const startupTimeout = 30_000;
const stopTimeout = 5_000;

interface IRunningSession extends IMissionControlServerSession {
	readonly running: boolean;
}

function isLocalPath(path: string): boolean {
	return typeof path === 'string' && isAbsolute(path) && !path.includes('\0') && (!isWindows || /^[a-zA-Z]:[\\/]/.test(path));
}

function matchesHost(expected: IMissionControlServerIdentity, actual: IMissionControlServerIdentity | undefined): boolean {
	return !!actual && expected.platform === process.platform && expected.architecture === process.arch
		&& /^[a-f0-9]{40}$/.test(expected.commit)
		&& (['commit', 'quality', 'platform', 'architecture', 'provenance'] as const).every(key =>
			typeof expected[key] === 'string' && expected[key].trim().length > 0 && expected[key] === actual[key]);
}

/** Starts one isolated, host-selected VS Code Server per grant. The returned session owns the process and its files. */
export class MissionControlServerSupervisor {
	private readonly _artifact: IServerArtifact;
	private readonly _expected: IMissionControlServerIdentity;

	constructor(private readonly _provisioning: IMissionControlServerProvisioning) {
		this._artifact = Object.freeze({ ..._provisioning.artifact });
		this._expected = Object.freeze({ ..._provisioning.expected });
	}

	async start(token: CancellationToken): Promise<IMissionControlServerSession> {
		CancellationToken.throwIfCanceled(token);
		const startup = new CancellationTokenSource(token);
		const timer = setTimeout(() => startup.cancel(), startupTimeout);
		let run: string | undefined;
		let session: IRunningSession | undefined;
		let endpoint: MissionControlServerEndpoint | undefined;
		try {
			const { root, nodePath } = this._artifact;
			const base = tmpdir();
			if (!isLocalPath(root) || !isLocalPath(nodePath) || !isLocalPath(base) || (isWindows && !this._provisioning.verifyWindowsAcl)) {
				throw new Error('Missing local server provisioning');
			}
			const identity = await raceCancellationError(this._provisioning.verifyArtifact(this._artifact, startup.token), startup.token);
			if (!matchesHost(this._expected, identity)) {
				throw new Error('Unverified server artifact');
			}
			CancellationToken.throwIfCanceled(startup.token);
			run = await fs.mkdtemp(join(base, 'vsc-mc-'));
			const socket = isWindows ? createRandomIPCHandle() : join(run, 's.sock');
			if (!isWindows && Buffer.byteLength(socket) > 103) {
				throw new Error('Local socket path too long');
			}
			const tokenFile = join(run, 'server.auth');
			const connectionToken = randomUUID();
			await this._verifyPrivate(run, 'directory', startup.token);
			const home = join(run, 'home');
			await fs.mkdir(home, { mode: 0o700 });
			if (process.platform === 'darwin') {
				await fs.mkdir(join(home, 'Library'), { mode: 0o700 });
				await fs.symlink(join(homedir(), 'Library', 'Keychains'), join(home, 'Library', 'Keychains'));
			}
			const file = await fs.open(tokenFile, 'wx', 0o600);
			try {
				await this._verifyPrivate(tokenFile, 'tokenFile', startup.token);
				await file.writeFile(connectionToken);
			} finally {
				await file.close();
			}

			CancellationToken.throwIfCanceled(startup.token);
			endpoint = new MissionControlServerEndpoint(socket, connectionToken, isWindows ? t => this._verifyPrivate(socket, 'pipe', t, session?.pid) : undefined);
			const child = launch(this._artifact, run, socket, tokenFile);
			if (!child.pid) {
				child.on('error', () => { /* spawn failed */ });
				throw new Error('Server spawn failed');
			}
			session = supervise(child, child.pid, run, endpoint, token);
			await raceCancellationError(waitForServer(child, session, socket, startup.token), startup.token);
			await fs.unlink(tokenFile);
			CancellationToken.throwIfCanceled(startup.token);
			if (!session.running) {
				throw new Error('Server exited during startup');
			}
			return session;
		} catch {
			try {
				if (session) {
					await session.stop();
				} else {
					endpoint?.dispose();
					if (run) {
						await removeRun(run);
					}
				}
			} catch {
				// A failed cleanup must not replace the cancellation or the generic failure below.
			}
			CancellationToken.throwIfCanceled(token);
			// Neither provisioning errors nor native process and filesystem errors may expose local paths or credentials.
			throw new Error('Unable to start a verified private VS Code Server');
		} finally {
			clearTimeout(timer);
			startup.dispose(true);
		}
	}

	private async _verifyPrivate(path: string, kind: 'directory' | 'tokenFile' | 'pipe', token: CancellationToken, pid?: number): Promise<void> {
		CancellationToken.throwIfCanceled(token);
		if (isWindows) {
			try {
				if (this._provisioning.verifyWindowsAcl && await raceCancellationError(this._provisioning.verifyWindowsAcl(path, kind, token, pid), token) === true) {
					return;
				}
			} catch {
				CancellationToken.throwIfCanceled(token);
			}
		} else {
			const entry = await fs.lstat(path);
			if (entry.uid === process.getuid?.() && (entry.mode & 0o077) === 0 && (kind === 'directory' ? entry.isDirectory() : entry.isFile())) {
				return;
			}
		}
		throw new Error('Unable to verify private VS Code Server access');
	}
}

function launch(artifact: IServerArtifact, run: string, socket: string, tokenFile: string) {
	const home = join(run, 'home');
	return spawn(artifact.nodePath, [
		join(artifact.root, 'out', 'server-main.js'), '--start-server', `--socket-path=${socket}`, `--connection-token-file=${tokenFile}`,
		`--server-data-dir=${join(run, 'server')}`, `--extensions-dir=${join(run, 'extensions')}`, '--disable-telemetry', '--force-disable-user-env',
		// If this host dies without stopping it, the server exits once no editor is connected or can still reconnect.
		'--enable-remote-auto-shutdown', `--reconnection-grace-time=${gitHubEnvironmentAccessLifetime / 1000}`,
	], {
		cwd: artifact.root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
		env: {
			PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
			HOME: home, USERPROFILE: home, APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local'),
			TMPDIR: run, TMP: run, TEMP: run, ELECTRON_RUN_AS_NODE: '1',
			...(artifact.isDevelopment ? { VSCODE_DEV: '1', NODE_ENV: 'development' } : {}),
		},
	});
}

async function waitForServer(child: ReturnType<typeof launch>, session: IMissionControlServerSession, socket: string, token: CancellationToken): Promise<void> {
	const listening = new DeferredPromise<void>();
	const output = createInterface({ input: child.stdout });
	const store = new DisposableStore();
	store.add(session.onDidExit(() => listening.error(new Error('Server exited before listening'))));
	output.on('error', error => listening.error(error));
	output.on('line', line => {
		if (line === `Extension host agent listening on ${socket}`) {
			listening.complete();
		}
	});
	try {
		await raceCancellationError(listening.p, token);
		// server-main announces the socket before reading the token file. Wait for a protected route to reject anonymous access.
		const stream = store.add(await session.server.openStream(token));
		await stream.write(VSBuffer.fromString(`GET /${Schemas.vscodeRemoteResource} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
		const forbidden = 'HTTP/1.1 403 ';
		let status = '';
		while (status.length < forbidden.length) {
			const chunk = await stream.read();
			if (!chunk) {
				break;
			}
			status += chunk.slice(0, forbidden.length - status.length).toString();
		}
		if (status !== forbidden) {
			throw new Error('Server authentication not ready');
		}
	} finally {
		store.dispose();
		output.close();
		child.stdout.resume();
	}
}

function supervise(child: ReturnType<typeof launch>, pid: number, run: string, endpoint: MissionControlServerEndpoint, token: CancellationToken): IRunningSession {
	const store = new DisposableStore();
	const onDidExit = store.add(new Emitter<void>());
	const exited = new DeferredPromise<void>();
	let stopping: Promise<void> | undefined;
	/**
	 * Only an unreaped server still owns its PID. On POSIX the repository helper signals its live tree from the leaves up,
	 * so no descendant is orphaned before it is found. Windows parent IDs can be stale, so only the server is ended there.
	 */
	const terminate = async () => {
		if (!isWindows && !exited.isSettled) {
			await killTree(pid, true, () => { /* Failures fall back to the server alone. */ }).catch(() => { /* Likewise. */ });
		}
		try {
			if (!exited.isSettled) {
				child.kill('SIGKILL');
			}
		} catch { /* Only the exit event confirms termination. */ }
	};
	// On POSIX the tree terminator starts synchronously and outlives this process.
	const onHostExit = () => { void terminate(); };
	const stop = () => {
		if (!stopping) {
			endpoint.dispose();
			stopping = raceTimeout((async () => {
				await terminate();
				await exited.p;
				await removeRun(run);
				return true;
			})(), stopTimeout).then(stopped => {
				if (!stopped) {
					throw new Error('Unable to confirm VS Code Server shutdown');
				}
			});
		}
		return stopping;
	};
	const dispose = () => { void stop().catch(() => { /* stop() reports failure to awaiting callers */ }); };
	const onExit = () => {
		exited.complete();
		process.off('exit', onHostExit);
		dispose();
		onDidExit.fire();
		store.dispose();
	};
	child.once('exit', onExit);
	child.on('error', dispose);
	child.stdout.on('error', dispose);
	process.once('exit', onHostExit);
	store.add(token.onCancellationRequested(dispose));
	return {
		pid, server: endpoint, onDidExit: onDidExit.event, stop, dispose,
		get running() { return !stopping && child.exitCode === null && child.signalCode === null; },
	};
}

async function removeRun(run: string): Promise<void> {
	try {
		await fs.rm(run, { recursive: true, force: true, maxRetries: 3 });
	} catch {
		throw new Error('Unable to remove private VS Code Server data');
	}
}
