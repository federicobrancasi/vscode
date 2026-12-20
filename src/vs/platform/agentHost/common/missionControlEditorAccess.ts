/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../../../base/common/event.js';

/** Local owner status only. No registration identifier, endpoint or server credential crosses this boundary. */
export type MissionControlEditorAccessStatus =
	| { readonly state: 'unavailable' | 'off' }
	| { readonly state: 'armed' | 'starting' | 'active'; readonly expiresAt: number }
	| { readonly state: 'pending'; readonly expiresAt: number; readonly requestId: string; readonly clientLabel: string };

/** The Windows owner's local management interface. Not served over AHP. */
export interface IMissionControlEditorAccess {
	readonly onDidChange: Event<MissionControlEditorAccessStatus>;
	getStatus(): Promise<MissionControlEditorAccessStatus>;
	start(): Promise<void>;
	claim(requestId: string): Promise<boolean>;
	respond(requestId: string, approved: boolean): Promise<void>;
	stop(): Promise<void>;
}
