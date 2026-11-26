// SPDX-License-Identifier: AGPL-3.0-or-later

import {parseApplyEverywhereJob} from '@app/api/cosmetics/CosmeticsEverywhere';
import {getCosmeticsService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/**
 * "Set everywhere" (spec 5.6): writes the choice to each community counted by the request, re-checking each
 * under the member write lock. Idempotent, so a redelivery after a failure rewrites the same choice.
 */
const applyCosmeticsEverywhere: WorkerTaskHandler = async (payload, helpers) => {
	const job = parseApplyEverywhereJob(payload);
	const result = await getCosmeticsService().applyCosmeticsEverywhere(job);
	helpers.logger.info(
		{userId: job.userId.toString(), guildCount: job.guildIds.length, ...result},
		'Applied member cosmetics everywhere',
	);
};

export default applyCosmeticsEverywhere;
