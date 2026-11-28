// SPDX-License-Identifier: AGPL-3.0-or-later

import {getGameIconService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/**
 * The daily game icon sweep (plan Decision 3, amended 2026-11-28): queues the deletion of retired and discarded
 * blobs once they are 7 days old, deletes `none` and `failed` rows unused for 90 days, and queues a refresh for
 * `ok` rows past their check time. `GameIconService.sweep` has the details.
 */
const sweepGameIcons: WorkerTaskHandler = async (_payload, helpers) => {
	const result = await getGameIconService().sweep();
	helpers.logger.info(result, 'Swept game icons');
};

export default sweepGameIcons;
