/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';

/** Verify the same user-visible operations and independent server-side results on both clients. */
export async function verifyEditor(page: Page, run: string, client: 'web' | 'desktop', log: (message: string) => void) {
	const project = join(run, 'project');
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
	for (let i = 0; i < 100 && readFileSync(source, 'utf8').trimEnd() !== expected; i++) {
		await delay(100);
	}
	assert.equal(readFileSync(source, 'utf8').trimEnd(), expected);
	log('Editor save and host readback passed');

	for (let i = 0; i < 100 && !existsSync(join(project, marker)); i++) {
		await delay(100);
	}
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
	return { source, expected };
}
