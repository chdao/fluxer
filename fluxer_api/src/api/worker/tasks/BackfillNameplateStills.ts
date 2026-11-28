// SPDX-License-Identifier: AGPL-3.0-or-later

import {createNameplateStillsBackfill} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

const RUN_ID = /^[0-9a-f-]{36}$/;

/**
 * One page of the operator-triggered name banner stills backfill (`NameplateStillsBackfill`), queued by
 * `POST /admin/cosmetics/nameplate-stills/backfill` and then by each page for the next. A job of a run that has been
 * taken over, or that is done, does nothing.
 */
const backfillNameplateStills: WorkerTaskHandler = async (payload, helpers) => {
	const runId = payload.run_id;
	if (typeof runId !== 'string' || !RUN_ID.test(runId)) {
		helpers.logger.warn('Ignored a malformed name banner stills backfill job');
		return;
	}
	await createNameplateStillsBackfill().runPage(runId, {isLastAttempt: helpers.attempt?.isLastAttempt ?? false});
};

export default backfillNameplateStills;
