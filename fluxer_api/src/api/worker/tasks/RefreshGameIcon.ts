// SPDX-License-Identifier: AGPL-3.0-or-later

import {getGameIconService} from '@app/api/middleware/ServiceSingletons';
import {STEAM_APP_ID_MAX, STEAM_APP_ID_MIN} from '@fluxer/constants/src/GameIconConstants';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/** `{source: 'steam', app_id: '<decimal>'}`, as `GameIconService` queues it; anything else is `null`. */
export function parseRefreshGameIconPayload(payload: Record<string, unknown>): number | null {
	if (payload.source !== 'steam') return null;
	const raw = payload.app_id;
	const appId = typeof raw === 'string' && /^[0-9]{1,10}$/.test(raw) ? Number(raw) : raw;
	if (typeof appId !== 'number' || !Number.isSafeInteger(appId)) return null;
	return appId >= STEAM_APP_ID_MIN && appId <= STEAM_APP_ID_MAX ? appId : null;
}

/**
 * Re-checks one game icon with Steam (spec 6.3 lifetimes), under the single-flight lock. Queued by a validation
 * that found the row due and by the daily sweep; a duplicate finds the row fresh or the lock taken and does
 * nothing. The job carries no user.
 */
const refreshGameIcon: WorkerTaskHandler = async (payload, helpers) => {
	const appId = parseRefreshGameIconPayload(payload);
	if (appId === null) {
		helpers.logger.warn({job: payload}, 'Ignored a malformed game icon refresh');
		return;
	}
	const row = await getGameIconService().refresh(appId);
	helpers.logger.info({source: 'steam', app_id: appId, state: row?.state ?? null}, 'Refreshed game icon');
};

export default refreshGameIcon;
