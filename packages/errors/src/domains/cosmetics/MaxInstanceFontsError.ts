// SPDX-License-Identifier: AGPL-3.0-or-later

import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {BadRequestError} from '@fluxer/errors/src/domains/core/BadRequestError';

export class MaxInstanceFontsError extends BadRequestError {
	constructor(maxFonts: number) {
		super({
			code: APIErrorCodes.MAX_INSTANCE_FONTS,
			messageVariables: {count: maxFonts},
		});
	}
}
