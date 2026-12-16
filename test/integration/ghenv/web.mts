/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { createEndpoint } from './endpoint.mjs';
import { verifyEditor } from './editorWorkflow.mts';

const [dev, app, extension, authority, project] = process.argv.slice(2);
const run = process.env.GHENV_TEST_ROOT;
assert.ok(run && project === join(run, 'project'));
const terminate = new Promise<void>(resolve => process.once('SIGTERM', resolve));
const root = resolve(import.meta.dirname, '../../..');
process.chdir(dev);
process.env.VSCODE_DEV_VSCODE_ROOT = root;
process.env.VSCODE_DEV_NO_SSL = '1';
const require = createRequire(join(dev, 'package.json'));
const config = require('./out/server/config.js').default(true);
assert.equal(config.devVSCodeRoot, root);
const handler: RequestListener = require('./out/server/app.js').default({ ...config, log: false }).callback();
const resources = new DisposableStore();
const bridge = 'out/vs/workbench/api/browser/mainThreadGitHubEnvironmentResolver.js';
const server = createServer((req, res) => {
	if (req.headers.host !== new URL(origin).host) {
		res.writeHead(403).end();
		return;
	}
	if (req.url?.split('?')[0] === `/vscode-sources/${bridge}`) {
		res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }).end(readFileSync(join(app, bridge)));
		return;
	}
	handler(req, res);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
// vscode.dev unregisters its resource service worker on localhost. The dev extension must use localhost.
const origin = `http://127.0.0.1:${address.port}`;
const extensionUrl = `http://localhost:${address.port}/ghenv-extension`;
const url = `${origin}/+${Buffer.from(extensionUrl).toString('base64')}/${authority}${project}?vscode-quality=dev`;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
	const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
	const page = await context.newPage();
	const log = (message: string) => {
		console.log('GHENV_WEB', message);
		appendFileSync(join(run, 'browser.log'), message + '\n');
	};
	const waitForProbe = async (...previous: number[]): Promise<number> => {
		const file = join(run, 'proof.json');
		for (let i = 0; i < 300; i++) {
			if (existsSync(file)) {
				const proof = JSON.parse(readFileSync(file, 'utf8'));
				if (proof.success && typeof proof.pid === 'number' && !previous.includes(proof.pid)) {
					log(`Probe trusted=${proof.trusted}, Git active=${proof.gitIsActive}, Git on server=${proof.gitRemoteExtensionKind}`);
					return proof.pid;
				}
			}
			await delay(100);
		}
		throw new Error('Timed out waiting for a fresh workspace probe');
	};
	const files = new Set(['package.json', 'package.nls.json', 'dist/web/extension.js', 'dist/webOpener.js']);
	const intercept = new RegExp(`^(?!${origin.replaceAll('.', '\\.')}/)`);
	await context.route(intercept, async route => {
		const uri = new URL(route.request().url());
		if (uri.href.startsWith(`${extensionUrl}/`)) {
			const headers = { 'access-control-allow-origin': origin };
			const { pathname } = uri;
			const name = pathname.slice('/ghenv-extension/'.length);
			if (!files.has(name)) {
				return route.fulfill({ status: 404 });
			}
			log(`requested ${name}`);
			if (name === 'package.json') {
				// Keep the real resolver and its dependencies, not the optional Marketplace extension pack.
				const manifest = JSON.parse(readFileSync(join(extension, name), 'utf8'));
				delete manifest.extensionPack;
				return route.fulfill({ headers, json: manifest });
			}
			return route.fulfill({ headers, path: join(extension, name), contentType: name.endsWith('.js') ? 'text/javascript' : 'application/json' });
		}
		return route.abort('blockedbyclient');
	});
	// Each editor has an independent fixture endpoint, never a shared server route.
	const endpoints = new Map<Page, ReturnType<typeof createEndpoint>>();
	endpoints.set(page, createEndpoint(resources));
	await context.exposeBinding('ghenvFixture', async ({ frame, page: caller }, command: string, id?: number | string, data?: string) => {
		const current = new URL(frame.url());
		const call = endpoints.get(caller);
		assert.ok(call && frame === caller.mainFrame() && current.origin === origin && current.pathname === new URL(url).pathname);
		if (command === 'info' || command === 'bootstrap') {
			log('browser worker requested fixture');
		}
		if (command === 'write') {
			assert.ok(typeof id === 'number' && typeof data === 'string');
			return call(command, [id, VSBuffer.wrap(Buffer.from(data, 'base64'))]);
		}
		const result = await call(command, id);
		return result instanceof VSBuffer ? Buffer.from(result.buffer).toString('base64') : result;
	});
	page.on('pageerror', error => log(`page error: ${error.name}`));
	page.on('response', response => {
		if (response.status() >= 400 && response.url().startsWith(origin)) {
			log(`response ${response.status()} ${new URL(response.url()).pathname.slice(-100)}`);
		}
	});
	const watchResolver = (editor: Page) => editor.on('console', message => {
		const match = message.text().match(/resolveAuthority\((ghenv|tunnel)[^)]*\)|No remote extension installed|No resolver found|returned managed authority|GitHub Environment resolver is no longer active|GitHub Environments remote resolution is not available|Only the local development resolver|Failed to load the extension|CANNOT use API proposal|Failed to fetch dynamically imported module/i);
		if (match) {
			log(match[0]);
		}
	});
	watchResolver(page);
	try {
		await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
		log(`editor HTTP ${new URL(page.url()).origin === origin ? 'local' : 'unexpected origin'}`);
		const closedFile = (editor: Page) => editor.locator('.explorer-folders-view .label-name').filter({ hasText: /^closed\.txt$/ }).first();
		await closedFile(page).waitFor({ timeout: 60000 });
		await page.screenshot({ path: join(run, 'web.png') });
		const initialPid = await waitForProbe();
		log(`Explorer opened remote fixture, workspace host ${initialPid}`);
		await page.waitForFunction(() => navigator.serviceWorker.getRegistration().then(r => !!r?.active), undefined, { timeout: 15000 });
		const second = await context.newPage();
		const secondResources = resources.add(new DisposableStore());
		endpoints.set(second, createEndpoint(secondResources));
		watchResolver(second);
		await second.goto(page.url(), { waitUntil: 'domcontentloaded', timeout: 90000 });
		await closedFile(second).waitFor({ timeout: 60000 });
		const secondPid = await waitForProbe(initialPid);
		await second.close();
		endpoints.delete(second);
		resources.delete(secondResources);
		await page.bringToFront();
		log(`Closed independent tab with workspace host ${secondPid}`);
		// Trust only the generated folder and verify it stays trusted across the reload.
		await page.locator('.part.banner').getByText('Manage', { exact: true }).click({ timeout: 10000 });
		const trust = page.locator('.workspace-trust-buttons .monaco-button').filter({ hasText: /^Trust$/ });
		await trust.waitFor({ timeout: 10000 });
		assert.equal(new URL(page.url()).pathname, new URL(url).pathname);
		await trust.click();
		await trust.waitFor({ state: 'hidden', timeout: 15000 });
		await page.keyboard.press('Escape');
		log('Granted trust to the scratch project');
		assert.equal(await waitForProbe(secondPid), initialPid, 'Closing the other tab interrupted the original workspace host');
		await page.reload({ waitUntil: 'commit' });
		resources.clear();
		endpoints.set(page, createEndpoint(resources));
		await closedFile(page).waitFor({ timeout: 90000 });
		const reloadedPid = await waitForProbe(initialPid, secondPid);
		log(`Fresh workspace host ${reloadedPid} after reload`);
		assert.equal(new URL(page.url()).pathname, new URL(url).pathname);
		assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller), 'No local resource worker after reload');
		const assets = await page.evaluate(async ({ authority, project }) => {
			const read = (name: string) => fetch(`/loopback?${encodeURIComponent(JSON.stringify({ scheme: 'vscode-remote', authority, path: `${project}/${name}` }))}`);
			const observed = await read('asset.png');
			const hash = await crypto.subtle.digest('SHA-256', await observed.arrayBuffer());
			const missing = await read('no-such-asset.txt');
			return [observed.status, Array.from(new Uint8Array(hash)), missing.status];
		}, { authority, project });
		const expected = createHash('sha256').update(readFileSync(join(project, 'asset.png'))).digest();
		assert.deepStrictEqual(assets, [200, Array.from(expected), 404]);
		log('Remote icon SHA-256 matched and missing asset returned 404');
		await verifyEditor(page, run, 'web', log);
		appendFileSync(join(run, 'web-ready'), 'ok');
		await terminate;
	} catch (error) {
		if (process.argv.includes('--inspect-window') && !page.isClosed()) {
			await page.screenshot({ path: join(run, 'web-failure.png') });
			console.error(`Error: Inspect web-failure.png. ${error instanceof Error ? error.message.split('\n')[0] : 'Browser check failed'}`);
			await terminate;
		}
		throw error;
	}
} finally {
	await browser.close();
	resources.dispose();
	server.closeAllConnections();
	server.close();
}
// The dev server also creates application-wide background jobs without a teardown API.
process.exit(0);
