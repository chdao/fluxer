// SPDX-License-Identifier: AGPL-3.0-or-later

import {parseClearJob} from '@app/api/cosmetics/CosmeticsCleanup';
import {getCosmeticsCleanup} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/**
 * Member cosmetics clearing jobs (spec 5.6): a source community left, a banner deleted or blocked, a font
 * deleted. Idempotent, so a redelivery after a failure simply walks what is left.
 */
const clearNameplateWearers: WorkerTaskHandler = async (payload, helpers) => {
	const job = parseClearJob(payload);
	const result = await getCosmeticsCleanup().run(job);
	helpers.logger.info({job: payload, ...result}, 'Cleared member cosmetics');
};

export default clearNameplateWearers;
