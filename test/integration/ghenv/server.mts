/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { DeferredPromise, raceTimeout } from '../../../src/vs/base/common/async.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { Schemas } from '../../../src/vs/base/common/network.js';
import { constObservable } from '../../../src/vs/base/common/observable.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { createRandomIPCHandle } from '../../../src/vs/base/parts/ipc/node/ipc.net.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { WebPubSubRelayTransport } from '../../../src/vs/platform/agentHost/browser/webPubSubRelayTransport.js';
import { cloudSandboxAddress } from '../../../src/vs/platform/agentHost/common/cloudSandboxAgentHost.js';
import type { IMissionControlEnvironmentService } from '../../../src/vs/platform/agentHost/common/missionControlEnvironment.js';
import { RemoteAgentHostEntryType, type IRemoteAgentHostService } from '../../../src/vs/platform/agentHost/common/remoteAgentHostService.js';
import { MissionControlServerEndpoint } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlServerEndpoint.js';
import { MissionControlServerSupervisor, type IMissionControlServerSession } from '../../../src/vs/platform/agentHost/node/missionControl/missionControlServerSupervisor.js';
import { DiskFileSystemProviderClient } from '../../../src/vs/platform/files/common/diskFileSystemProviderClient.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import product from '../../../src/vs/platform/product/common/product.js';
import { connectRemoteAgentExtensionHost, connectRemoteAgentManagement, type IConnectionOptions } from '../../../src/vs/platform/remote/common/remoteAgentConnection.js';
import { ManagedRemoteConnection } from '../../../src/vs/platform/remote/common/remoteAuthorityResolver.js';
import { RemoteSocketFactoryService } from '../../../src/vs/platform/remote/common/remoteSocketFactoryService.js';
import { SignService } from '../../../src/vs/platform/sign/node/signService.js';
import { MainThreadGitHubEnvironmentResolver } from '../../../src/vs/workbench/api/browser/mainThreadGitHubEnvironmentResolver.js';
import { resolveGitHubEnvironment } from '../../../src/vs/workbench/api/common/extHostGitHubEnvironmentResolver.js';
import { ExtHostManagedSocket } from '../../../src/vs/workbench/api/node/extHostTunnelService.js';
import type { IWorkbenchEnvironmentService } from '../../../src/vs/workbench/services/environment/common/environmentService.js';
import type { IExtHostContext } from '../../../src/vs/workbench/services/extensions/common/extHostCustomers.js';
import { ExtensionHostKind } from '../../../src/vs/workbench/services/extensions/common/extensionHostKind.js';
import { MessageType, createMessageOfType, isMessageOfType } from '../../../src/vs/workbench/services/extensions/common/extensionHostProtocol.js';
import { RemoteExtensionEnvironmentChannelClient } from '../../../src/vs/workbench/services/remote/common/remoteAgentEnvironmentChannel.js';
import { REMOTE_FILE_SYSTEM_CHANNEL_NAME } from '../../../src/vs/workbench/services/remote/common/remoteFileSystemProviderClient.js';
import { createProtocolClient, installProtocolServer } from './protocol.mjs';
import { createTestRelay } from './service.mjs';
import { armTestOwner, testEndpoint, testOwner } from './owner.mjs';

const root = resolve(import.meta.dirname, '../../..');
const id = 'env_fixture';
const authority = `ghenv+${Buffer.from(id).toString('hex')}`;

async function connect(store: DisposableStore, supervisor: Pick<MissionControlServerSupervisor, 'start'>) {
	const relay = await createTestRelay(store);
	const { access, owner } = testOwner(store, relay, supervisor);
	installProtocolServer(store, relay.server, { scopedRelayCredentials: true, gitHubEnvironmentServer: access });
	const logService = new NullLogService();
	const transport = new WebPubSubRelayTransport(relay.options, logService);
	const client = createProtocolClient(store, transport, { clientId: relay.options.clientId, trustedEditorTransport: transport });
	const address = cloudSandboxAddress(id);
	const resolver = store.add(new MainThreadGitHubEnvironmentResolver(
		upcastPartial<IExtHostContext>({ extensionHostKind: ExtensionHostKind.LocalProcess }),
		upcastPartial<IWorkbenchEnvironmentService>({ isExtensionDevelopment: true, remoteAuthority: authority }),
		upcastPartial<IMissionControlEnvironmentService>({
			enabled: true, accountKey: '123', ownEnvironmentId: constObservable(undefined),
			hosts: constObservable([{ id, kind: 'user-local', status: 'online', name: 'Test server' }]),
			discoveredOnlineHostIds: constObservable(new Set([id])),
			async initialize() { }, async refresh() { },
			async connect(selected) {
				assert.equal(selected, id);
				await client.connect();
				await relay.authenticate(client);
				await client.ping();
				await armTestOwner(store, owner);
			}
		}),
		upcastPartial<IRemoteAgentHostService>({
			onDidChangeConnections: Event.None,
			getEntryByAddress: key => key === address ? { name: 'Test server', connection: { type: RemoteAgentHostEntryType.CloudSandbox, address, environmentId: id, environmentKind: 'user-local' } } : undefined,
			getConnection: key => key === address ? client : undefined
		})
	));
	const resolved = await resolveGitHubEnvironment(resolver, authority, CancellationToken.None);
	assert.ok(resolved.connectionToken && resolved.connectionToken === access.grant.get()?.server.connectionToken, 'Expected the test server binding');
	const connectTo = new ManagedRemoteConnection(1);
	const remoteSocketFactoryService = new RemoteSocketFactoryService();
	store.add(remoteSocketFactoryService.register(connectTo.type, {
		supports: target => target.id === connectTo.id,
		connect: async (_target, path, query, label) => ExtHostManagedSocket.connect(await resolved.makeConnection(), path, query, label)
	}));
	const options: IConnectionOptions = {
		addressProvider: { getAddress: async () => ({ connectTo, connectionToken: resolved.connectionToken }) },
		commit: product.commit, quality: product.quality, remoteSocketFactoryService, signService: new SignService(), logService, ipcLogger: null
	};
	return { options, owner, client };
}

async function check(run: string, options: IConnectionOptions, pid: number, store: DisposableStore, output?: { launched: Promise<number>; exited: Promise<number> }) {
	const management = store.add(await connectRemoteAgentManagement(options, authority, 'renderer'));
	store.add(management.protocol);
	const channel = management.client.getChannel('remoteextensionsenvironment');
	const environment = await RemoteExtensionEnvironmentChannelClient.getEnvironmentData(channel, authority, undefined);
	assert.equal(environment.pid, pid, 'Unexpected server process');
	assert.equal(environment.arch, process.arch, 'Unexpected server architecture');
	console.log(`Management connected to the local server (${process.platform}/${environment.arch}, PID ${pid})`);

	const files = store.add(new DiskFileSystemProviderClient(management.client.getChannel(REMOTE_FILE_SYSTEM_CHANNEL_NAME), { pathCaseSensitive: process.platform === 'linux' }));
	const path = join(run, 'round trip.bin');
	const resource = URI.file(path).with({ scheme: Schemas.vscodeRemote, authority });
	// Exceed the managed writer's queue budget with one legitimate protocol message.
	const payload = randomBytes(5 * 1024 * 1024 + 1);
	await files.writeFile(resource, payload, { create: true, overwrite: false, unlock: false, atomic: false });
	assert.ok(payload.equals(await readFile(path)), 'Host readback mismatch');
	const reply = randomBytes(payload.length);
	await writeFile(path, reply);
	assert.ok(reply.equals(await files.readFile(resource)), 'Client readback mismatch');
	console.log(`Remote file transfer verified (${payload.length} bytes each way)`);

	const host = store.add(await connectRemoteAgentExtensionHost(options, { language: 'en' }));
	store.add(host.protocol);
	const ready = await Event.toPromise(host.protocol.onMessage, store);
	assert.ok(isMessageOfType(ready, MessageType.Ready), 'Expected the extension host Ready message');
	const child = await output?.launched;
	if (child !== undefined) {
		assert.ok(child > 0 && child !== pid);
	}
	console.log(child ? `Extension host ready (PID ${child})` : 'Extension host ready');
	host.protocol.send(createMessageOfType(MessageType.Terminate));
	host.protocol.sendDisconnect();
	await host.protocol.drain();
	if (output) {
		assert.equal(await output.exited, child, 'Expected the launched extension host to exit');
	} else {
		const deadline = Date.now() + 15_000;
		while (!await RemoteExtensionEnvironmentChannelClient.getExtensionHostExitInfo(channel, authority, host.reconnectionToken)) {
			assert.ok(Date.now() < deadline, 'Timed out waiting for extension host exit');
			await delay(100);
		}
	}
	console.log('Extension host exit confirmed by the server');
	management.protocol.sendDisconnect();
	await management.protocol.drain();
}

async function runSupervised(run: string) {
	assert.notEqual(process.platform, 'win32', 'Supervised Windows launch requires independent pipe and file ACL verification');
	const store = new DisposableStore();
	const revision = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
	const identity = { platform: process.platform, architecture: process.arch, quality: 'development', provenance: 'offline-fixture', commit: revision() };
	const supervisor = new MissionControlServerSupervisor({
		artifact: { root, nodePath: process.execPath, isDevelopment: true },
		expected: identity,
		// The local development checkout is not a signed distribution artifact.
		async verifyArtifact(artifact) {
			assert.equal(artifact.root, root);
			assert.equal(artifact.nodePath, process.execPath);
			return { ...identity, commit: revision() };
		}
	});
	let session: IMissionControlServerSession | undefined;
	try {
		const { options, owner, client } = await connect(store, {
			start: async token => session = await supervisor.start(token)
		});
		assert.ok(session);
		const exited = Event.toPromise(session.onDidExit, store);
		assert.ok(await raceTimeout(check(run, options, session.pid, store).then(() => true), 120_000), 'Timed out checking the supervised server');
		await owner.stop();
		await exited;
		await client.ping();
		assert.equal((await owner.getStatus()).state, 'off');
		console.log('Owner Stop terminated the supervised server and preserved the chat connection');
	} finally {
		store.dispose();
		await session?.stop();
	}
}

async function runServer(run: string) {
	const home = join(run, 'home');
	await mkdir(join(home, 'Library'), { recursive: true });
	if (process.platform === 'darwin') {
		await symlink(join(homedir(), 'Library/Keychains'), join(home, 'Library/Keychains'));
	}
	const socket = process.platform === 'win32' ? createRandomIPCHandle() : join(run, 'server.sock');
	const token = randomUUID();
	const tokenFile = join(run, 'server.auth');
	await writeFile(tokenFile, token, { mode: 0o600 });
	const child = spawn(process.execPath, [
		join(root, 'out/server-main.js'), '--start-server', `--socket-path=${socket}`, `--connection-token-file=${tokenFile}`,
		`--server-data-dir=${join(run, 'server')}`, `--extensions-dir=${join(run, 'extensions')}`, '--disable-telemetry', '--force-disable-user-env'
	], {
		cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
			HOME: home, USERPROFILE: home, APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local'),
			TMPDIR: run, TMP: run, TEMP: run, VSCODE_DEV: '1', NODE_ENV: 'development'
		}
	});
	const store = new DisposableStore();
	const closed = once(child, 'close');
	const listening = new DeferredPromise<void>();
	const launched = new DeferredPromise<number>();
	const exited = new DeferredPromise<number>();
	const output = createInterface({ input: child.stdout });
	const failures = new Set<string>();
	const errors = createInterface({ input: child.stderr });
	errors.on('line', line => {
		const code = /\b(?:ERR_[A-Z_]+|MODULE_NOT_FOUND|EACCES|EPERM|ENOENT|EADDRINUSE|EPIPE)\b/.exec(line);
		if (code) {
			failures.add(code[0]);
		}
	});
	output.on('line', line => {
		if (line.includes(`Extension host agent listening on ${socket}`)) {
			console.log(`Local server listening on ${process.platform === 'win32' ? 'a Windows named pipe' : 'a Unix socket'}`);
			listening.complete();
		}
		const match = /\[ExtensionHostConnection\] <(?<pid>\d+)> (?<operation>Launched Extension Host Process|Extension Host Process exited)/.exec(line);
		if (match?.groups) {
			(match.groups.operation.startsWith('Launched') ? launched : exited).complete(Number(match.groups.pid));
		}
	});
	try {
		const result = await raceTimeout(Promise.race([
			listening.p.then(async () => {
				assert.ok(child.pid);
				const { options, owner, client } = await connect(store, testEndpoint(store.add(new MissionControlServerEndpoint(socket, token))));
				await check(run, options, child.pid, store, { launched: launched.p, exited: exited.p });
				await owner.stop();
				await client.ping();
				return true;
			}),
			closed.then(([code]) => { throw new Error(`The test server exited early (code ${code}; ${[...failures].join(', ') || 'no diagnostic code'})`); })
		]), 120_000);
		assert.ok(result, 'Timed out waiting for the local server proof');
	} finally {
		store.dispose();
		output.close();
		errors.close();
		if (child.exitCode === null && child.signalCode === null) {
			child.kill();
		}
		await closed;
	}
}

const run = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'ghenv-server-')));
try {
	if (process.argv.includes('--supervised')) {
		await runSupervised(run);
	} else {
		await runServer(run);
	}
} finally {
	await rm(run, { recursive: true, force: true, maxRetries: 10 });
}
console.log('PASS: local server and extension host stopped; fixture removed');
// PersistentProtocol starts a process-wide load estimator interval.
process.exit(0);
