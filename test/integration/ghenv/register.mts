/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { registerHooks } from 'node:module';

// The fixture runs with Node's type stripping; use the repository's compiled Core modules.
registerHooks({
	resolve(specifier, context, next) {
		if (context.parentURL?.startsWith(new URL('./', import.meta.url).href)) {
			if (specifier.startsWith('../../../src/')) {
				return next(specifier.replace('../../../src/', '../../../out/'), context);
			}
			if (specifier.startsWith('./') && specifier.endsWith('.mjs')) {
				return next(specifier.replace(/\.mjs$/, '.mts'), context);
			}
		}
		return next(specifier, context);
	}
});
