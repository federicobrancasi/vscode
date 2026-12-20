/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { status as ariaStatus } from '../../../../base/browser/ui/aria/aria.js';
import { disposableTimeout } from '../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { safeIntl } from '../../../../base/common/date.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { Disposable, DisposableStore, IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, derived, IObservable, observableValue } from '../../../../base/common/observable.js';
import { language } from '../../../../base/common/platform.js';
import Severity from '../../../../base/common/severity.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IAgentHostService } from '../../../../platform/agentHost/common/agentService.js';
import type { IMissionControlEditorAccess, MissionControlEditorAccessStatus } from '../../../../platform/agentHost/common/missionControlEditorAccess.js';
import { GitHubEnvironmentsEnabledSettingId, IMissionControlAvailabilityService, IMissionControlSharingService } from '../../../../platform/agentHost/common/missionControlEnvironment.js';
import { ChatAIDisabledSettingId } from '../../../../platform/chat/common/chatSettings.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { bindContextKey, observableConfigValue, observableContextKey } from '../../../../platform/observable/common/platformObservableUtils.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { ChatContextKeys } from '../common/actions/chatContextKeys.js';

export const START_EDITOR_ACCESS_ID = 'sessions.tunnelHost.startTemporaryEditorAccess';
export const STOP_EDITOR_ACCESS_ID = 'sessions.tunnelHost.stopTemporaryEditorAccess';
export const REVIEW_EDITOR_ACCESS_REQUEST_ID = 'sessions.tunnelHost.reviewTemporaryEditorAccessRequest';
export const EDITOR_ACCESS_STATUS_ENTRY_ID = 'status.missionControlEditorAccess';

/** Whether this window can start temporary editor access now. */
export const EditorAccessCanStartContext = new RawContextKey<boolean>('missionControlEditorAccessCanStart', false);
/** Whether temporary editor access is armed, starting, waiting for approval or active, so that it can be stopped. */
export const EditorAccessOnContext = new RawContextKey<boolean>('missionControlEditorAccessOn', false);

const MAX_CLIENT_LABEL_LENGTH = 64;
const UNAVAILABLE: MissionControlEditorAccessStatus = { state: 'unavailable' };
const timeFormat = safeIntl.DateTimeFormat(language, { hour: 'numeric', minute: '2-digit' });

type OnStatus = Extract<MissionControlEditorAccessStatus, { readonly expiresAt: number }>;
type PendingStatus = Extract<MissionControlEditorAccessStatus, { readonly state: 'pending' }>;

function isOn(status: MissionControlEditorAccessStatus): status is OnStatus {
	return status.state === 'armed' || status.state === 'starting' || status.state === 'pending' || status.state === 'active';
}

function formatTime(time: number): string {
	return timeFormat.value.format(time);
}

function unavailableMessage(): string {
	return localize('editorAccess.unavailable', "Temporary editor access requires AI features, GitHub Environments, and sharing this computer as a GitHub environment, as allowed by your organization.");
}

/** Shows a client label as one short line, without control or formatting characters that could disguise it. */
function toDisplayLabel(label: string): string {
	const text = label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim();
	if (!text) {
		return localize('editorAccess.unknownDevice', "Unknown device");
	}
	const characters = Array.from(text);
	return characters.length > MAX_CLIENT_LABEL_LENGTH ? `${characters.slice(0, MAX_CLIENT_LABEL_LENGTH - 1).join('')}\u2026` : text;
}

/**
 * Lets the local owner of this computer start, approve and stop temporary editor access through its GitHub
 * environment, using only the local Agent Host management connection. Access never starts without the owner's
 * confirmation in this window, and each device that asks is approved separately in one window.
 */
export class MissionControlEditorAccessController extends Disposable {

	private readonly _status = observableValue<MissionControlEditorAccessStatus>(this, UNAVAILABLE);
	/** Increments with each status, so that a late snapshot never replaces a newer change. */
	private _statusVersion = 0;
	/** AI features, GitHub Environments, sharing as a GitHub environment and the host policy allow editor access. */
	private readonly _eligible: IObservable<boolean>;
	private readonly _canStart: IObservable<boolean>;
	private readonly _statusEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	/** The latest request this window tried to claim, which it claims at most once; `claimed` is unknown while claiming. */
	private _request: { readonly id: string; claimed: boolean | undefined } | undefined;
	private _confirmingStart = false;
	/** Dismisses confirmations that are still open when this window closes. */
	private readonly _lifetime = new CancellationTokenSource();

	constructor(
		private readonly _access: IMissionControlEditorAccess,
		@IMissionControlSharingService sharingService: IMissionControlSharingService,
		@IMissionControlAvailabilityService availabilityService: IMissionControlAvailabilityService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IDialogService private readonly _dialogService: IDialogService,
		@INotificationService private readonly _notificationService: INotificationService,
		@IStatusbarService private readonly _statusbarService: IStatusbarService,
		@IHostService hostService: IHostService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._register(toDisposable(() => this._lifetime.dispose(true)));
		const chatEnabled = observableContextKey<boolean>(ChatContextKeys.enabled.key, contextKeyService);
		const aiDisabled = observableConfigValue(ChatAIDisabledSettingId, false, configurationService);
		const gitHubEnvironmentsEnabled = observableConfigValue(GitHubEnvironmentsEnabledSettingId, false, configurationService);
		this._eligible = derived(this, reader => chatEnabled.read(reader) === true
			&& aiDisabled.read(reader) !== true
			&& gitHubEnvironmentsEnabled.read(reader) === true
			&& sharingService.state.read(reader) === 'enabled'
			&& availabilityService.hostPolicy.read(reader) === 'allowed');
		this._canStart = derived(this, reader => this._status.read(reader).state === 'off' && this._eligible.read(reader));
		this._register(bindContextKey(EditorAccessCanStartContext, contextKeyService, reader => this._canStart.read(reader)));
		this._register(bindContextKey(EditorAccessOnContext, contextKeyService, reader => isOn(this._status.read(reader))));
		this._register(autorun(reader => this._updateStatusEntry(this._status.read(reader))));

		// Only a focused window offers to review a request, so that the owner sees it where they work.
		const focused = observableValue(this, hostService.hasFocus);
		this._register(hostService.onDidChangeFocus(value => focused.set(value, undefined)));
		this._register(autorun(reader => {
			const status = this._status.read(reader);
			if (status.state === 'pending' && focused.read(reader) && this._eligible.read(reader)) {
				void this._review(status, false);
			}
		}));

		this._register(this._access.onDidChange(status => this._setStatus(status)));
		void this._refreshStatus();
	}

	/** Starts temporary editor access after the owner confirms it, unless it can no longer start by then. */
	async start(): Promise<void> {
		if (this._confirmingStart) {
			return;
		}
		this._confirmingStart = true;
		const store = new DisposableStore();
		const cts = store.add(new CancellationTokenSource(this._lifetime.token));
		try {
			const status = await this._refreshStatus();
			if (this._store.isDisposed) {
				return;
			}
			if (!this._canStart.get()) {
				this._notificationService.info(isOn(status) ? localize('editorAccess.alreadyOn', "Temporary editor access is already on.") : unavailableMessage());
				return;
			}
			// Dismisses the confirmation once access can no longer start, e.g. when sharing stops or another window starts it.
			store.add(autorun(reader => {
				if (!this._canStart.read(reader)) {
					cts.cancel();
				}
			}));
			const { confirmed } = await this._dialogService.confirm({
				type: Severity.Warning,
				message: localize('editorAccess.startMessage', "Start Temporary Editor Access?"),
				detail: localize('editorAccess.startDetail', "You approve the next device that asks. An approved device gets full access to this computer with your permissions: any folder or file, terminals, tasks, extensions and debuggers. Access ends when it expires, when you stop it, or when sharing stops."),
				primaryButton: localize({ key: 'editorAccess.startButton', comment: ['&& denotes a mnemonic'] }, "&&Start"),
				custom: true,
				token: cts.token,
			});
			if (!confirmed || this._store.isDisposed) {
				return;
			}
			if (!this._canStart.get()) {
				this._notificationService.info(unavailableMessage());
				return;
			}
			await this._access.start();
		} catch (error) {
			this._logService.error('Failed to start temporary editor access', error);
			this._notificationService.error(localize('editorAccess.startFailed', "Couldn't start temporary editor access: {0}", toErrorMessage(error)));
		} finally {
			this._confirmingStart = false;
			store.dispose();
		}
	}

	/** Stops temporary editor access only; sharing this computer is unchanged. */
	async stop(): Promise<void> {
		try {
			await this._access.stop();
		} catch (error) {
			this._logService.error('Failed to stop temporary editor access', error);
			this._notificationService.error(localize('editorAccess.stopFailed', "Couldn't stop temporary editor access: {0}", toErrorMessage(error)));
		}
	}

	/** Reviews the pending request in this window, when the owner selects it. */
	async reviewRequest(): Promise<void> {
		const status = this._status.get();
		if (status.state === 'pending') {
			await this._review(status, true);
		}
	}

	private _setStatus(status: MissionControlEditorAccessStatus): void {
		const previous = this._status.get();
		this._statusVersion++;
		this._status.set(status, undefined);
		this._announce(previous, status);
	}

	private async _refreshStatus(): Promise<MissionControlEditorAccessStatus> {
		const version = this._statusVersion;
		try {
			const status = await this._access.getStatus();
			if (!this._store.isDisposed && version === this._statusVersion) {
				this._setStatus(status);
			}
		} catch (error) {
			this._logService.warn('Failed to read the temporary editor access status', error);
		}
		return this._status.get();
	}

	private _isCurrentRequest(requestId: string, status = this._status.get()): boolean {
		return status.state === 'pending' && status.requestId === requestId && Date.now() < status.expiresAt;
	}

	/** Claims a request once in this window and, if this window claimed it, asks the owner whether to allow it. */
	private async _review(request: PendingStatus, userInitiated: boolean): Promise<void> {
		const { requestId } = request;
		const label = toDisplayLabel(request.clientLabel);
		let record = this._request?.id === requestId ? this._request : undefined;
		if (!record) {
			if (!this._isCurrentRequest(requestId)) {
				return;
			}
			if (!this._eligible.get()) {
				if (userInitiated) {
					this._notificationService.info(unavailableMessage());
				}
				return;
			}
			record = { id: requestId, claimed: undefined };
			this._request = record;
			try {
				record.claimed = await this._access.claim(requestId);
			} catch (error) {
				this._logService.warn('Failed to claim the temporary editor access request', error);
				// Nothing was claimed, so selecting the request can try again.
				if (this._request === record) {
					this._request = undefined;
				}
				return;
			}
			if (record.claimed) {
				await this._confirmRequest(request, label);
				return;
			}
		}
		if (userInitiated && record.claimed === false && !this._store.isDisposed) {
			this._notificationService.info(localize('editorAccess.reviewedElsewhere', "The request for temporary editor access from '{0}' is shown in another window.", label));
		}
	}

	/** Allows a claimed request only if the owner confirms it while it is current and this window is still eligible. */
	private async _confirmRequest(request: PendingStatus, label: string): Promise<void> {
		const { requestId } = request;
		if (this._store.isDisposed || !this._isCurrentRequest(requestId)) {
			return;
		}
		const store = new DisposableStore();
		const cts = store.add(new CancellationTokenSource(this._lifetime.token));
		try {
			// Dismisses the request once it is no longer pending or allowed, e.g. when it expires or sharing stops.
			store.add(autorun(reader => {
				if (!this._eligible.read(reader) || !this._isCurrentRequest(requestId, this._status.read(reader))) {
					cts.cancel();
				}
			}));
			store.add(disposableTimeout(() => cts.cancel(), Math.max(0, request.expiresAt - Date.now())));
			const { confirmed } = await this._dialogService.confirm({
				type: Severity.Warning,
				message: localize('editorAccess.requestMessage', "Allow Editor Access from '{0}'?", label),
				detail: localize('editorAccess.requestDetail', "'{0}' would get full access to this computer with your permissions: any folder or file, terminals, tasks, extensions and debuggers. Allow only if you asked from that device. The request expires at {1}.", label, formatTime(request.expiresAt)),
				primaryButton: localize({ key: 'editorAccess.allowButton', comment: ['&& denotes a mnemonic'] }, "&&Allow"),
				cancelButton: localize('editorAccess.declineButton', "Decline"),
				custom: true,
				token: cts.token,
			});
			if (this._store.isDisposed) {
				return;
			}
			if (!this._isCurrentRequest(requestId)) {
				this._notificationService.info(localize('editorAccess.requestStale', "The request for temporary editor access from '{0}' is no longer pending.", label));
				return;
			}
			// This window claimed the request, so it declines it when access is no longer allowed rather than leaving it pending.
			const noLongerEligible = cts.token.isCancellationRequested || !this._eligible.get();
			if (noLongerEligible) {
				this._notificationService.info(unavailableMessage());
			}
			await this._access.respond(requestId, confirmed && !noLongerEligible);
		} catch (error) {
			this._logService.error('Failed to answer the temporary editor access request', error);
			this._notificationService.error(localize('editorAccess.respondFailed', "Couldn't answer the request for temporary editor access: {0}", toErrorMessage(error)));
		} finally {
			store.dispose();
		}
	}

	private _announce(previous: MissionControlEditorAccessStatus, status: MissionControlEditorAccessStatus): void {
		// A window that connects while access is on shows it in the status bar without interrupting.
		if (previous.state === status.state || previous.state === 'unavailable') {
			return;
		}
		if (status.state === 'armed') {
			ariaStatus(localize('editorAccess.armedAnnouncement', "Temporary editor access is waiting for a device. It expires at {0}.", formatTime(status.expiresAt)));
		} else if (status.state === 'active') {
			ariaStatus(localize('editorAccess.activeAnnouncement', "Temporary editor access is on. It expires at {0}.", formatTime(status.expiresAt)));
		} else if (!isOn(status) && isOn(previous)) {
			ariaStatus(localize('editorAccess.endedAnnouncement', "Temporary editor access ended."));
		}
	}

	private _updateStatusEntry(status: MissionControlEditorAccessStatus): void {
		if (!isOn(status)) {
			this._statusEntry.clear();
			return;
		}
		const entry = this._getStatusEntry(status);
		if (this._statusEntry.value) {
			this._statusEntry.value.update(entry);
		} else {
			this._statusEntry.value = this._statusbarService.addEntry(entry, EDITOR_ACCESS_STATUS_ENTRY_ID, StatusbarAlignment.LEFT, { location: { id: 'status.host', priority: Number.POSITIVE_INFINITY }, alignment: StatusbarAlignment.RIGHT });
		}
	}

	private _getStatusEntry(status: OnStatus): IStatusbarEntry {
		const name = localize('editorAccess.statusName', "Temporary Editor Access");
		const time = formatTime(status.expiresAt);
		let text: string;
		let description: string;
		switch (status.state) {
			case 'armed':
				text = `$(radio-tower) ${localize('editorAccess.statusWaiting', "Editor Access: Waiting")}`;
				description = localize('editorAccess.statusWaitingDescription', "Temporary editor access is waiting for a device. It expires at {0}. Select to stop it.", time);
				break;
			case 'pending':
				text = `$(bell-dot) ${localize('editorAccess.statusNeedsApproval', "Editor Access: Needs Approval")}`;
				description = localize('editorAccess.statusNeedsApprovalDescription', "'{0}' asked for temporary editor access. The request expires at {1}. Select to review it.", toDisplayLabel(status.clientLabel), time);
				break;
			case 'starting':
				text = `$(loading~spin) ${localize('editorAccess.statusStarting', "Editor Access: Starting")}`;
				description = localize('editorAccess.statusStartingDescription', "Temporary editor access is starting for the device you approved. It expires at {0}. Select to stop it.", time);
				break;
			case 'active':
				text = `$(radio-tower) ${localize('editorAccess.statusOn', "Editor Access: On")}`;
				description = localize('editorAccess.statusOnDescription', "Temporary editor access is on. It expires at {0}. Select to stop it.", time);
				break;
		}
		return {
			name,
			text,
			ariaLabel: description,
			tooltip: description,
			command: status.state === 'pending' ? REVIEW_EDITOR_ACCESS_REQUEST_ID : STOP_EDITOR_ACCESS_ID,
			kind: 'prominent',
		};
	}
}

const CATEGORY = localize2('editorAccess.category', "Remote Connections");

function registerEditorAccessCommands(controller: MissionControlEditorAccessController): IDisposable {
	const store = new DisposableStore();
	store.add(registerAction2(class extends Action2 {
		constructor() {
			super({
				id: START_EDITOR_ACCESS_ID,
				title: localize2('editorAccess.start', "Start Temporary Editor Access..."),
				category: CATEGORY,
				f1: true,
				precondition: EditorAccessCanStartContext,
			});
		}

		run(): Promise<void> {
			return controller.start();
		}
	}));
	store.add(registerAction2(class extends Action2 {
		constructor() {
			super({
				id: STOP_EDITOR_ACCESS_ID,
				title: localize2('editorAccess.stop', "Stop Temporary Editor Access"),
				category: CATEGORY,
				f1: true,
				precondition: EditorAccessOnContext,
			});
		}

		run(): Promise<void> {
			return controller.stop();
		}
	}));
	store.add(CommandsRegistry.registerCommand(REVIEW_EDITOR_ACCESS_REQUEST_ID, () => controller.reviewRequest()));
	return store;
}

/**
 * Offers temporary editor access only in local windows of an Agent Host whose local management connection supports it.
 * Other windows register no commands and never ask for its status.
 */
export class MissionControlEditorAccessContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.missionControlEditorAccess';

	constructor(
		@IAgentHostService agentHostService: IAgentHostService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		const access = agentHostService.missionControlEditorAccess;
		if (!access || environmentService.remoteAuthority) {
			return;
		}
		const controller = this._register(instantiationService.createInstance(MissionControlEditorAccessController, access));
		this._register(registerEditorAccessCommands(controller));
	}
}
