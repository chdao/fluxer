// SPDX-License-Identifier: AGPL-3.0-or-later

import type {UserID} from '@app/api/BrandedTypes';
import {
	GAME_ICON_STEAM_REQUESTS_PER_DAY,
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE,
	GAME_ICON_USER_FETCHES_PER_HOUR,
} from '@fluxer/constants/src/GameIconConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const KEY_PREFIX = 'game_icon_budget';

/**
 * The two game icon rate limits (spec 6.3, plan Decision 8), counted in KV so every API process shares them.
 *
 * - Per user: at most `GAME_ICON_USER_FETCHES_PER_HOUR` never-seen apps start a fetch, over a sliding hour
 *   (this hour's count plus the previous hour's, weighted by how much of it still lies within the last 60
 *   minutes), so a client cannot double its budget across an hour boundary.
 * - Per instance: `GAME_ICON_STEAM_REQUESTS_PER_MINUTE` in each clock minute and `GAME_ICON_STEAM_REQUESTS_PER_DAY`
 *   in each UTC day, one token per Steam request.
 *
 * `incr` is the atomic gate: a take passes only when its own increment keeps the count within the limit, so
 * concurrent takes from any number of processes cannot together exceed it. The keys carry a user id and a
 * count, never an app id.
 */
export class GameIconBudget {
	constructor(
		private readonly kv: IKVProvider,
		private readonly clock: () => number = () => Date.now(),
	) {}

	async takeUserFetch(userId: UserID): Promise<boolean> {
		const now = this.clock();
		const hour = Math.floor(now / HOUR_MS);
		const previousWeight = 1 - (now - hour * HOUR_MS) / HOUR_MS;
		const currentKey = `${KEY_PREFIX}:user:${userId}:${hour}`;
		const [previousRaw, currentRaw] = await this.kv.mget(`${KEY_PREFIX}:user:${userId}:${hour - 1}`, currentKey);
		const carried = Number(previousRaw ?? 0) * previousWeight;
		// Refused without counting, so a client hammering a spent budget does not push it further out.
		if (carried + Number(currentRaw ?? 0) >= GAME_ICON_USER_FETCHES_PER_HOUR) return false;
		const count = await this.kv.incr(currentKey);
		await this.kv.expire(currentKey, (2 * HOUR_MS) / 1000);
		return carried + count <= GAME_ICON_USER_FETCHES_PER_HOUR;
	}

	/** One Steam request: both windows must have room. */
	async takeSteamRequest(): Promise<boolean> {
		const now = this.clock();
		const minuteKey = `${KEY_PREFIX}:steam:minute:${Math.floor(now / MINUTE_MS)}`;
		const minute = await this.kv.incr(minuteKey);
		await this.kv.expire(minuteKey, (2 * MINUTE_MS) / 1000);
		if (minute > GAME_ICON_STEAM_REQUESTS_PER_MINUTE) return false;
		const dayKey = `${KEY_PREFIX}:steam:day:${Math.floor(now / DAY_MS)}`;
		const day = await this.kv.incr(dayKey);
		await this.kv.expire(dayKey, (2 * DAY_MS) / 1000);
		return day <= GAME_ICON_STEAM_REQUESTS_PER_DAY;
	}
}
