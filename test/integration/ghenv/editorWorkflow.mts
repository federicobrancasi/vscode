/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';

export async function waitUntil(check: () => boolean, message: string) {
	for (let i = 0; i < 300; i++) {
		if (check()) {
			return;
		}
		await delay(100);
	}
	throw new Error(message);
}

async function invoke(page: Page, title: string) {
	await page.keyboard.press('F1');
	await page.locator('.quick-input-widget input:visible').first().fill(`>${title}`);
	await page.locator('.quick-input-widget .monaco-list-row .label-name').filter({ hasText: title }).first().click({ timeout: 10000 });
}

/** Verify the same user-visible operations and independent server-side results on both clients. */
export async function verifyEditor(page: Page, run: string, client: 'web' | 'desktop', log: (message: string) => void) {
	const project = join(run, 'project');
	const proof = join(run, 'proof.json');
	const { pid } = JSON.parse(readFileSync(proof, 'utf8'));
	assert.equal(await page.locator('.tabs-container .tab[data-resource-name="closed.txt"]').count(), 0);
	await page.keyboard.press('Meta+Shift+f');
	const search = page.locator('.search-view .search-widget textarea:visible').first();
	await search.fill('ghenv-closed-file-match', { timeout: 6000 });
	await search.press('Enter');
	await page.locator('.search-view').filter({ hasText: 'closed.txt' }).first().waitFor({ timeout: 12000 });
	assert.match(await page.locator('.search-view').first().innerText(), /1 result in 1 file/);
	log('Search in unopened file passed');
	await page.screenshot({ path: join(run, `${client}-search.png`) });

	await page.keyboard.press('Control+Shift+Backquote');
	await page.locator('.terminal.xterm.focus').first().waitFor({ timeout: 15000 });
	const marker = `${client}-terminal.txt`;
	await page.keyboard.type(`printf "REMOTE%s\\n" _TERMINAL > ${marker}`);
	await page.keyboard.press('Enter');
	await page.keyboard.press('Meta+Shift+e');
	await page.locator('.explorer-folders-view .label-name').filter({ hasText: /^index\.js$/ }).first().dblclick({ timeout: 10000 });
	const editor = page.locator('.editor-instance .monaco-editor.focused').first();
	await editor.waitFor({ timeout: 10000 });
	await page.keyboard.press('Meta+ArrowDown');
	await page.keyboard.type(`// ${client} edit`);
	await page.keyboard.press('Meta+s');
	const source = join(project, 'index.js');
	const expected = `const answer = 42;\nconsole.log(answer);\n// ${client} edit`;
	await waitUntil(() => readFileSync(source, 'utf8').trimEnd() === expected, 'Host readback mismatch');
	log('Editor save and host readback passed');

	await waitUntil(() => existsSync(join(project, marker)), 'Terminal marker missing');
	assert.equal(readFileSync(join(project, marker), 'utf8').trim(), 'REMOTE_TERMINAL');
	await page.locator('.activitybar [aria-label^="Source Control"]:visible').first().click({ timeout: 5000 });
	const sidebar = page.locator('.part.sidebar');
	await sidebar.locator('.codicon-refresh:visible').first().click({ timeout: 15000 });
	await sidebar.filter({ hasText: marker }).first().waitFor({ timeout: 15000 });
	log('Terminal write and Git status passed');
	await page.screenshot({ path: join(run, `${client}-git.png`) });

	await page.locator('.editor-instance .monaco-editor .view-line').filter({ hasText: 'console.log' }).first().click();
	await page.keyboard.press('F9');
	await page.locator('.editor-instance .codicon-debug-breakpoint').first().waitFor({ timeout: 10000 });
	await page.keyboard.press('F5');
	const frame = page.locator('.stack-frame').filter({ hasText: 'index.js' }).first();
	await frame.waitFor({ timeout: 30000 });
	assert.match(await frame.locator('.line-number').innerText(), /^2(:|$)/);
	log('Debugger paused in index.js on line 2');
	await page.screenshot({ path: join(run, `${client}-debug.png`) });
	await page.keyboard.press('Shift+F5');
	await frame.waitFor({ state: 'hidden', timeout: 15000 });

	const lines = page.locator('.editor-instance .monaco-editor .view-line');
	await lines.filter({ hasText: /(?:desktop|web)\s+edit/ }).first().click();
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
	await invoke(page, 'Developer: Connection: Trigger Reconnect');
	await waitUntil(() => reconnects().every((count, index) => count > before[index]), 'Both server connections must reconnect');
	await dirty.waitFor({ timeout: 5000 });
	assert.equal(readFileSync(source, 'utf8').trimEnd(), expected);
	await lines.filter({ hasText: /reconnect\s+edit/ }).first().click();
	await page.keyboard.press('Meta+s');
	await waitUntil(() => readFileSync(source, 'utf8').trimEnd() === `${expected}\n// reconnect edit`, 'Post-reconnect save failed');
	// A stale probe file from before the disconnect cannot prove the same extension host is still running.
	unlinkSync(proof);
	await invoke(page, 'GitHub Environment: Verify Test Workspace');
	await waitUntil(() => existsSync(proof), 'Workspace extension did not answer after reconnect');
	const current = JSON.parse(readFileSync(proof, 'utf8'));
	assert.ok(current.trusted && current.gitIsActive && current.gitRemoteExtensionKind && current.pid === pid);
	log('Both streams reconnected; workspace host and dirty edit survived');
	await page.screenshot({ path: join(run, `${client}-reconnect.png`) });
}
