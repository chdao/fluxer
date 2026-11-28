// SPDX-License-Identifier: AGPL-3.0-or-later

import {getGameIconService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/**
 * The hourly game icon refresh pass (plan Decision 3, amended 2026-11-28): queues a few refreshes of `ok` rows
 * past their check time, most overdue first, to run at once. `GameIconService.refreshDue` has the cap and why.
 */
const refreshDueGameIcons: WorkerTaskHandler = async (_payload, helpers) => {
	const result = await getGameIconService().refreshDue();
	helpers.logger.info(result, 'Queued game icon refreshes');
};

export default refreshDueGameIcons;
