// SPDX-License-Identifier: AGPL-3.0-or-later

import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {BadRequestError} from '@fluxer/errors/src/domains/core/BadRequestError';

/** Every personal slot the `max_personal_nameplates` limit gives the user is in use. */
export class MaxPersonalNameplatesError extends BadRequestError {
	constructor(maxNameplates: number) {
		super({
			code: APIErrorCodes.MAX_PERSONAL_NAMEPLATES,
			messageVariables: {count: maxNameplates},
		});
	}
}
