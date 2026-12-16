/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';

async function verify(context: vscode.ExtensionContext) {
	if (vscode.env.remoteName !== 'ghenv') { throw new Error(`Expected remoteName 'ghenv', got '${vscode.env.remoteName ?? ''}'`); }
	if (context.extension.extensionKind !== vscode.ExtensionKind.Workspace) { throw new Error('Expected remote workspace extension kind'); }
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length !== 1) { throw new Error(`Expected 1 workspace folder, got ${folders ? folders.length : 0}`); }
	const folder = folders[0].uri;
	// The remote extension host transforms the client's vscode-remote URI into a file URI.
	if (folder.scheme !== 'file') {
		throw new Error(`Expected a server-side file URI, got scheme '${folder.scheme}'`);
	}
	const nonce = process.env.GHENV_TEST_NONCE;
	if (!nonce) { throw new Error('GHENV_TEST_NONCE is not set'); }
	const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, 'sentinel.txt'));
	if (Buffer.from(bytes).toString('utf8').replace(/\r?\n$/, '') !== nonce) {
		throw new Error('sentinel.txt does not match GHENV_TEST_NONCE');
	}
	const git = vscode.extensions.getExtension('vscode.git');
	if (vscode.workspace.isTrusted && git && !git.isActive) {
		await git.activate();
	}
	const proof = {
		success: true,
		pid: process.pid,
		ppid: process.ppid,
		extensionKind: 'workspace',
		trusted: vscode.workspace.isTrusted,
		gitIsActive: Boolean(git?.isActive),
		gitRemoteExtensionKind: git?.extensionKind === vscode.ExtensionKind.Workspace,
		workspaceScheme: folder.scheme,
		remoteName: vscode.env.remoteName,
	};
	const root = process.env.GHENV_TEST_ROOT;
	if (!root) { throw new Error('GHENV_TEST_ROOT is not set'); }
	const expectedDir = fs.realpathSync.native(path.join(root, 'project'));
	if (fs.realpathSync.native(folder.fsPath) !== expectedDir) {
		throw new Error('Workspace path does not match GHENV_TEST_ROOT/project');
	}
	// Report to the private harness directory, never into an untrusted workspace.
	const tmp = path.join(root, `.ghenv-proof.${process.pid}.tmp`);
	fs.writeFileSync(tmp, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
	fs.renameSync(tmp, path.join(root, 'proof.json'));
	return proof;
}

export function activate(context: vscode.ExtensionContext) {
	const run = () => verify(context);
	// Git can join the workspace host after the trust event has already fired.
	const afterTrust = async () => {
		if (!vscode.extensions.getExtension('vscode.git')) {
			const registered = vscode.extensions.onDidChange(async () => {
				if (vscode.extensions.getExtension('vscode.git')) {
					registered.dispose();
					await run();
				}
			});
			context.subscriptions.push(registered);
		}
		return run();
	};
	context.subscriptions.push(vscode.commands.registerCommand('ghenvProbe.check', run), vscode.workspace.onDidGrantWorkspaceTrust(afterTrust));
	return run();
}
