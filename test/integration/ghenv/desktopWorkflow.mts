/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { verifyEditor, waitUntil } from './editorWorkflow.mts';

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
		const first = JSON.parse(readFileSync(join(run, 'proof.json'), 'utf8'));
		assert.ok(first.success && !first.trusted);
		await trustProject(page, project);
		log('Trusted the generated workspace');
		await verifyEditor(page, run, 'desktop', log);
	} catch (error) {
		if (page && !page.isClosed()) {
			await page.screenshot({ path: join(run, 'desktop-failure.png') });
		}
		throw error;
	} finally {
		await browser.close();
	}
}
