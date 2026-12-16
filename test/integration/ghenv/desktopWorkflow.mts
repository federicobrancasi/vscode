/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { globSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';
import { verifyEditor } from './editorWorkflow.mts';

async function waitUntil(check: () => boolean, message: string) {
	for (let i = 0; i < 300; i++) {
		if (check()) {
			return;
		}
		await delay(100);
	}
	throw new Error(message);
}

async function trustProject(page: Page, project: string) {
	const dialog = page.locator('.monaco-dialog-box').filter({ hasText: 'Do you trust the authors' });
	const manage = page.locator('.statusbar-item[id="status.workspaceTrust"] a.statusbar-item-label');
	await dialog.or(manage).first().waitFor();
	if (await dialog.isVisible()) {
		assert.ok((await dialog.innerText()).includes(project));
		assert.equal(await dialog.locator('[role="checkbox"][aria-checked="true"]').count(), 0);
		await dialog.locator('.monaco-button').filter({ hasText: /Yes, I trust the authors/ }).first().click();
		await dialog.waitFor({ state: 'hidden' });
	} else {
		await manage.click();
		const trust = page.locator('.workspace-trust-buttons .monaco-button').filter({ hasText: /^Trust$/ });
		await trust.click();
		await trust.waitFor({ state: 'hidden' });
		await page.keyboard.press('Escape');
	}
}

export async function verifyDesktop(run: string, project: string, port: number): Promise<void> {
	const directory = lstatSync(run);
	assert.ok(directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o777) === 0o700);
	assert.equal(project, join(run, 'project'));
	const [activePort, path] = readFileSync(join(run, 'client/DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
	assert.equal(Number(activePort), port);
	assert.match(path, /^\/devtools\/browser(?:\/[\w-]+)?$/);
	const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}${path}`);
	let page: Page | undefined;
	const log = (message: string) => console.log('GHENV_DESKTOP', message);
	try {
		await waitUntil(() => {
			page = browser.contexts().flatMap(context => context.pages()).find(candidate => /\/workbench(?:-dev)?\.html(?:[?#]|$)/.test(candidate.url()));
			return !!page;
		}, 'The temporary workbench page did not appear');
		assert.ok(page);
		await page.waitForFunction(() => document.title.includes('GitHub Environment handoff'));
		await page.bringToFront();
		await page.locator('.explorer-folders-view .label-name').filter({ hasText: /^closed\.txt$/ }).first().waitFor();
		const proof = () => JSON.parse(readFileSync(join(run, 'proof.json'), 'utf8'));
		const first = proof();
		assert.ok(first.success && !first.trusted);
		await trustProject(page, project);
		log('Trusted the generated workspace');
		const { source, expected } = await verifyEditor(page, run, 'desktop', log);
		const editor = page.locator('.editor-instance .monaco-editor .view-line');
		await editor.filter({ hasText: /desktop\s+edit/ }).first().click();
		await page.keyboard.press('Meta+ArrowDown');
		await page.keyboard.press('Enter');
		await page.keyboard.type('// reconnect edit');
		const dirty = page.locator('.tabs-container .tab.active.dirty');
		await dirty.waitFor({ timeout: 5000 });
		assert.equal(readFileSync(source, 'utf8').trimEnd(), expected);

		const reconnects = () => {
			const text = globSync('server/data/logs/*/remoteagent.log', { cwd: run }).map(file => readFileSync(join(run, file), 'utf8')).join('\n');
			return ['Management', 'ExtensionHost'].map(name => text.split(`[${name}Connection] The client has reconnected.`).length - 1);
		};
		const before = reconnects();
		await page.keyboard.press('Meta+Shift+p');
		await page.locator('.quick-input-widget .quick-input-box input:visible').first().fill('>Developer: Connection: Trigger Reconnect');
		await page.locator('.quick-input-widget .monaco-list-row').filter({ hasText: 'Trigger Reconnect' }).first().click({ timeout: 10000 });
		await waitUntil(() => reconnects().every((count, index) => count > before[index]), 'Both server connections must reconnect');
		await dirty.waitFor({ timeout: 5000 });
		assert.equal(readFileSync(source, 'utf8').trimEnd(), expected);
		await editor.filter({ hasText: /reconnect\s+edit/ }).first().click();
		await page.keyboard.press('Meta+s');
		await waitUntil(() => readFileSync(source, 'utf8').trimEnd() === `${expected}\n// reconnect edit`, 'Post-reconnect save failed');
		const current = proof();
		assert.ok(current.trusted && current.gitIsActive && current.gitRemoteExtensionKind && current.pid === first.pid);
		log('Both streams reconnected; workspace host and dirty edit survived');
		await page.screenshot({ path: join(run, 'desktop-reconnect.png') });
	} catch (error) {
		if (page && !page.isClosed()) {
			await page.screenshot({ path: join(run, 'desktop-failure.png') });
		}
		throw error;
	} finally {
		await browser.close();
	}
}
