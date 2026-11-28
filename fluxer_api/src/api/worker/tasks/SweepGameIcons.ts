// SPDX-License-Identifier: AGPL-3.0-or-later

import {getGameIconService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/**
 * The daily game icon sweep (plan Decision 3): deletes retired blobs once they are 7 days old and queues a
 * refresh for `ok` and `none` rows past their check time.
 */
const sweepGameIcons: WorkerTaskHandler = async (_payload, helpers) => {
	const result = await getGameIconService().sweep();
	helpers.logger.info(result, 'Swept game icons');
};

export default sweepGameIcons;
