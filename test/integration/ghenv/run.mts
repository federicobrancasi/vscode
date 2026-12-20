/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const here = import.meta.dirname;
const root = resolve(here, '../../..');
const { build }: typeof import('../../../build/node_modules/esbuild/lib/main.js') = createRequire(join(root, 'build/package.json'))('esbuild');
const extension = realpathSync(process.argv[2]);
const webRoot = process.argv.find(arg => arg.startsWith('--web='))?.slice('--web='.length);
// The simulated service is the only transport. `--service` is accepted for existing invocations.
for (const option of process.argv.slice(3)) {
	assert.notEqual(option, '--relay', 'The --relay fixture was removed. Run the service fixture, the default.');
	assert.ok(option === '--service' || option === '--inspect-window' || option.startsWith('--web='), `Unknown option: ${option}`);
}
const runtime = execFileSync(process.execPath, ['build/lib/node.ts'], { cwd: root, encoding: 'utf8' }).trim();
const electron = join(root, '.build/electron/Code - OSS.app/Contents/MacOS/Code - OSS');
for (const file of [runtime, electron, join(root, 'out/server-main.js'), join(extension, 'dist/node/extension.js')]) {
	assert.ok(existsSync(file), `Missing fixture input: ${file}`);
}
const run = realpathSync(mkdtempSync('/tmp/ghenv-'));
const app = mkdtempSync(join(root, '.build/ghenv-'));
const project = join(run, 'project');
const nonce = randomUUID();
const env = {
	PATH: process.env.PATH, TMPDIR: run, HOME: join(run, 'home'), LANG: process.env.LANG,
	USER: process.env.USER, SHELL: process.env.SHELL, NODE_ENV: 'development', VSCODE_DEV: '1', GHENV_TEST_ROOT: run
};

// Build a throwaway composition with fixture-only imports. Never modify out/ or an installed app.
async function fixtureModule(file: string, imports: Map<string, string>) {
	const used = new Set();
	const output = join(app, 'out', file);
	await build({
		entryPoints: [join(root, 'out', file)],
		tsconfig: join(here, 'tsconfig.json'),
		outfile: output,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		plugins: [{
			name: 'fixture-imports',
			setup(builder) {
				builder.onResolve({ filter: /.*/ }, args => {
					if (args.kind === 'entry-point') {
						return;
					}
					const replacement = imports.get(args.path);
					if (args.resolveDir === here && args.path.startsWith('./') && args.path.endsWith('.mjs')) {
						return { path: join(here, args.path.replace(/\.mjs$/, '.mts')) };
					}
					if (replacement) {
						used.add(args.path);
						return { path: join(here, replacement) };
					}
					if (args.path.startsWith('../../../src/')) {
						const path = join(app, 'out', args.path.slice('../../../src/'.length));
						return { path: relative(dirname(output), path), external: true };
					}
					return { path: args.path, external: true };
				});
			}
		}]
	});
	assert.equal(used.size, imports.size, 'Fixture imports no longer match the build');
}

const children: ReturnType<typeof spawn>[] = [];
const connections = new Map<string, Map<number, Set<string>>>();
function launch(executable: string, args: string[], environment: NodeJS.ProcessEnv) {
	const child = spawn(executable, args, { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
	children.push(child);
	let remaining = '';
	child.stdout.setEncoding('utf8').on('data', (data: string) => {
		const lines = (remaining + data).split('\n');
		remaining = lines.pop() ?? '';
		for (const line of lines) {
			if (line.startsWith('GHENV_FIXTURE') || line.startsWith('GHENV_WEB') || line.includes('Extension host agent listening on')) {
				console.log(line);
			}
			if (line.startsWith('GHENV_FIXTURE {')) {
				const { lane, stream, event } = JSON.parse(line.slice('GHENV_FIXTURE '.length));
				const streams = connections.get(lane) ?? new Map<number, Set<string>>();
				streams.set(stream, (streams.get(stream) ?? new Set<string>()).add(event));
				connections.set(lane, streams);
			}
			if (line.includes('Launched Extension Host Process.')) {
				console.log('Server launched workspace extension host');
			}
		}
	});
	child.stderr.on('data', data => {
		if (data.toString().includes('Activating extension \'fixture.ghenv-probe\' failed')) {
			console.error('The workspace probe failed to activate.');
		}
		if (webRoot) {
			for (const line of data.toString().split('\n')) {
				if (/^(?:TypeError|Error|AssertionError|TimeoutError|[a-zA-Z]+\.\w+: Timeout)/.test(line) && !/credential|auth|token/i.test(line)) {
					console.error(line.slice(0, 190));
				}
			}
		}
	});
	return child;
}

let interrupted = false;
process.on('SIGTERM', () => interrupted = true);
process.on('SIGINT', () => interrupted = true);
async function waitFor(file: string) {
	for (let i = 0; i < (process.argv.includes('--inspect-window') ? 4800 : webRoot ? 2400 : 900); i++) {
		assert.ok(!interrupted && children.every(c => c.exitCode === null && !c.signalCode), 'Fixture process exited early');
		if (existsSync(file)) {
			return;
		}
		await delay(100);
	}
	throw new Error(`Timed out waiting for ${file}`);
}

try {
	mkdirSync(join(env.HOME, 'Library'), { recursive: true });
	symlinkSync(join(homedir(), 'Library/Keychains'), join(env.HOME, 'Library/Keychains'));
	for (const dir of ['project', 'extensions', 'client/User', 'shared', 'server', 'remote-extensions']) {
		mkdirSync(join(run, dir), { recursive: true });
	}
	const copy = (from: string, to: string) => cpSync(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE });
	copy(join(root, 'out'), join(app, 'out'));
	for (const file of ['product.json', 'package.json']) {
		copyFileSync(join(root, file), join(app, file));
	}
	for (const dir of ['extensions', 'resources', '.build/builtInExtensions']) {
		mkdirSync(dirname(join(app, dir)), { recursive: true });
		symlinkSync(join(root, dir), join(app, dir));
	}
	// Renderer assets are loaded by URL relative to appRoot, not Node module resolution.
	for (const dir of ['@xterm', '@vscode/diff']) {
		cpSync(join(root, 'node_modules', dir), join(app, 'node_modules', dir), { recursive: true, dereference: true });
	}
	if (!webRoot) {
		await fixtureModule('vs/code/electron-main/app.js', new Map([
			['../../base/parts/ipc/electron-main/ipc.electron.js', 'desktop.mts']
		]));
	}
	await fixtureModule('vs/workbench/api/browser/mainThreadGitHubEnvironmentResolver.js', new Map([
		['../../../platform/agentHost/common/missionControlEnvironment.js', 'fixtureServices.mts'],
		['../../../platform/agentHost/common/remoteAgentHostService.js', 'fixtureServices.mts']
	]));
	const probe = join(run, 'remote-extensions/fixture.ghenv-probe-1.0.0');
	await build({ entryPoints: [join(here, 'probe/extension.cts')], outfile: join(probe, 'extension.cjs'), platform: 'node', format: 'cjs' });
	copyFileSync(join(here, 'probe/package.json'), join(probe, 'package.json'));
	writeFileSync(join(run, 'server.auth'), randomUUID(), { mode: 0o600 });
	writeFileSync(join(project, 'sentinel.txt'), `${nonce}\n`);
	writeFileSync(join(project, 'index.js'), 'const answer = 42;\nconsole.log(answer);\n');
	writeFileSync(join(project, 'closed.txt'), 'ghenv-closed-file-match\n');
	copyFileSync(join(root, 'extensions/git/resources/icons/git.png'), join(project, 'asset.png'));
	mkdirSync(join(project, '.vscode'));
	writeFileSync(join(project, '.vscode/settings.json'), JSON.stringify({ 'files.autoSave': 'off' }));
	writeFileSync(join(project, '.vscode/launch.json'), JSON.stringify({
		version: '0.2.0',
		configurations: [{
			name: 'Debug fixture', type: 'node', request: 'launch', runtimeExecutable: runtime,
			program: '${workspaceFolder}/index.js', console: 'internalConsole'
		}]
	}));
	writeFileSync(join(project, '.gitignore'), 'sentinel.txt\n');
	execFileSync('git', ['init', '--quiet'], { cwd: project, env });
	execFileSync('git', ['add', '--', 'index.js'], { cwd: project, env });
	writeFileSync(join(run, 'client/User/settings.json'), JSON.stringify({
		'window.title': 'GitHub Environment handoff',
		'workbench.startupEditor': 'none',
		'chat.remoteAgentHostsAutoConnect': false,
		'remote.autoForwardPorts': false,
		'terminal.integrated.defaultProfile.osx': 'bash',
		'terminal.integrated.profiles.osx': { bash: { path: '/bin/bash', args: ['--noprofile', '--norc'] } },
		'extensions.autoCheckUpdates': false,
		'extensions.autoUpdate': false,
		'git.autofetch': false
	}));
	const socket = join(run, 'server.sock');
	const server = launch(runtime, [
		join(root, 'out/server-main.js'), '--start-server', `--socket-path=${socket}`,
		`--connection-token-file=${join(run, 'server.auth')}`, `--server-data-dir=${join(run, 'server')}`,
		`--extensions-dir=${join(run, 'remote-extensions')}`, '--disable-telemetry', '--force-disable-user-env'
	], { ...env, GHENV_TEST_NONCE: nonce });
	await waitFor(socket);
	const authority = `ghenv+${Buffer.from('env_fixture').toString('hex')}`;
	const client = webRoot ? launch(process.execPath, [
		'--import', join(here, 'register.mts'), join(here, 'web.mts'), realpathSync(webRoot), app, extension, authority, project,
		...process.argv.slice(3).filter(arg => arg === '--inspect-window')
	], env) : launch(electron, [
		app, `--extensionDevelopmentPath=${extension}`, '--extensionDevelopmentKind=ui',
		`--user-data-dir=${join(run, 'client')}`, `--extensions-dir=${join(run, 'extensions')}`,
		`--shared-data-dir=${join(run, 'shared')}`, '--disable-updates', '--disable-telemetry', '--disable-experiments',
		'--skip-release-notes', '--skip-welcome', '--remote-debugging-port=0',
		`--folder-uri=vscode-remote://${authority}${project}`
	], { ...env, VSCODE_CLI: '1', ELECTRON_ENABLE_LOGGING: '1' });
	console.log(JSON.stringify({ run, client: client.pid, server: server.pid }));
	const result = join(run, 'proof.json');
	await waitFor(result);
	if (webRoot) {
		await waitFor(join(run, 'web-ready'));
	} else {
		const debug = join(run, 'client/DevToolsActivePort');
		await waitFor(debug);
		const port = Number(readFileSync(debug, 'utf8').split('\n')[0]);
		assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
		const { verifyDesktop } = await import('./desktopWorkflow.mts');
		try {
			await verifyDesktop(run, project, port);
		} catch (error) {
			if (process.argv.includes('--inspect-window')) {
				console.error(`Error: Inspect desktop-failure.png. ${error instanceof Error ? error.message.split('\n')[0] : 'Desktop check failed'}`);
				while (!interrupted && client.exitCode === null && !client.signalCode) {
					await delay(250);
				}
			}
			throw error;
		}
	}
	const proof = JSON.parse(readFileSync(result, 'utf8'));
	assert.equal(proof.ppid, server.pid, 'The probe did not run in a child of the server');
	assert.equal(proof.remoteName, 'ghenv');
	assert.equal(proof.success, true);
	assert.equal(proof.workspaceScheme, 'file');
	// The web run opens the original tab, an independent tab and a reload, each over its own service connection.
	assert.ok(connections.size >= (webRoot ? 3 : 1), 'Every editor connection must use the simulated service');
	const sockets = [...connections.values()].map(streams => [...streams.values()]);
	for (const lane of sockets) {
		assert.ok(lane.filter(events => events.has('read') && events.has('write')).length >= 2, 'Both server sockets must carry data in both directions');
	}
	const current = sockets.at(-1);
	assert.ok(current && current.length >= 4, 'Expected two fresh sockets on the reconnected editor');
	assert.ok(current.slice(-2).every(events => !events.has('close') && events.has('read') && events.has('write')));
	assert.strictEqual(sockets.flat().filter(events => !events.has('close')).length, 2, 'All earlier sockets must close');
	const logText = (pattern: string) => globSync(pattern, { cwd: run }).map(file => readFileSync(join(run, file), 'utf8')).join('\n');
	const serverLog = logText('server/data/logs/*/remoteagent.log');
	const clientLog = webRoot ? logText('browser.log') : logText('client/logs/*/window*/exthost/exthost.log');
	assert.ok(serverLog.includes('[ManagementConnection] New connection established.'));
	assert.ok(serverLog.includes(`[ExtensionHostConnection] <${proof.pid}> Launched Extension Host Process.`));
	if (webRoot) {
		assert.ok(serverLog.split('[ManagementConnection] New connection established.').length >= 3, 'Expected a new management connection after reload');
		assert.ok(proof.trusted && proof.gitIsActive && proof.gitRemoteExtensionKind);
	}
	assert.ok(clientLog.includes(webRoot ? 'browser worker requested fixture' : 'onResolveRemoteAuthority:ghenv'));
	assert.ok(!/onResolveRemoteAuthority:tunnel|resolveAuthority\(tunnel/.test(clientLog));
	for (const canary of [nonce, readFileSync(join(run, 'server.auth'), 'utf8')]) {
		assert.ok(!clientLog.includes(canary) && !serverLog.includes(canary), 'Unexpected fixture data in logs');
	}
	console.log('Workspace-only probe passed on the real server.', proof);
	if (process.argv.includes('--inspect-window')) {
		while (!interrupted && client.exitCode === null && !client.signalCode) {
			await delay(250);
		}
	}
} finally {
	for (const child of children.reverse()) {
		if (child.exitCode === null && !child.signalCode) {
			const stopped = once(child, 'exit');
			child.kill();
			await stopped;
		}
		// Give server-owned children a chance to finish flushing their log files after the parent exits.
		await delay(2000);
	}
	await Promise.all([run, app].map(async dir => {
		assert.match(dir, /\/ghenv-[\w-]{6}$/);
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 });
	}));
}
