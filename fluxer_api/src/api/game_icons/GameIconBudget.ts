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
 * Why a Steam request is made. A `first_fetch` (a validation's never-seen app, or the re-check of a `none` or
 * `failed` row) may use at most two thirds of each instance window, so one account starting many new games, or
 * cycling its own old ones, cannot starve the refreshes of icons everyone already sees; a `refresh` (of an
 * `ok` row) may use the whole window.
 */
export type SteamRequestPurpose = 'first_fetch' | 'refresh';

const FIRST_FETCH_SHARE_NUMERATOR = 2;
const FIRST_FETCH_SHARE_DENOMINATOR = 3;

/** The part of an instance window `limit` that `purpose` may use. */
export function steamRequestLimit(purpose: SteamRequestPurpose, limit: number): number {
	return purpose === 'refresh'
		? limit
		: Math.floor((limit * FIRST_FETCH_SHARE_NUMERATOR) / FIRST_FETCH_SHARE_DENOMINATOR);
}

/**
 * The two game icon rate limits (spec 6.3, plan Decision 8), counted in KV so every API process shares them.
 *
 * - Per user: at most `GAME_ICON_USER_FETCHES_PER_HOUR` never-seen apps start a fetch in any sliding hour. The
 *   count is this clock hour's plus the previous hour's, weighted by how much of the previous hour still lies
 *   within the last 60 minutes, so a client cannot double its budget across an hour boundary.
 * - Per instance: fixed windows, `GAME_ICON_STEAM_REQUESTS_PER_MINUTE` per clock minute and
 *   `GAME_ICON_STEAM_REQUESTS_PER_DAY` per UTC day, one count per Steam request, with the first-fetch share above.
 *
 * `incr` is the atomic gate: a take passes only when its own increment keeps the count within the limit, so
 * concurrent takes from any number of processes cannot together exceed it. Each counter is created with its
 * expiry in one `SET … EX … NX` before the first increment, so no crash leaves a counter without one. The keys
 * carry a user id and a count, never an app id.
 */
export class GameIconBudget {
	constructor(
		private readonly kv: IKVProvider,
		private readonly clock: () => number = () => Date.now(),
	) {}

	/** Whether `takeUserFetch` could pass now. Reads only; for refusing an over-budget user before any lock. */
	async peekUserFetch(userId: UserID): Promise<boolean> {
		const {carried, currentKey, previousKey} = this.userWindow(userId);
		const [previousRaw, currentRaw] = await this.kv.mget(previousKey, currentKey);
		return Number(previousRaw ?? 0) * carried + Number(currentRaw ?? 0) < GAME_ICON_USER_FETCHES_PER_HOUR;
	}

	async takeUserFetch(userId: UserID): Promise<boolean> {
		const {carried, currentKey, previousKey} = this.userWindow(userId);
		const [previousRaw, currentRaw] = await this.kv.mget(previousKey, currentKey);
		const weighted = Number(previousRaw ?? 0) * carried;
		// Refused without counting, so a client hammering a spent budget does not push it further out.
		if (weighted + Number(currentRaw ?? 0) >= GAME_ICON_USER_FETCHES_PER_HOUR) return false;
		const count = await this.increment(currentKey, (2 * HOUR_MS) / 1000);
		return weighted + count <= GAME_ICON_USER_FETCHES_PER_HOUR;
	}

	/** One Steam request: both instance windows must have room for `purpose`. */
	async takeSteamRequest(purpose: SteamRequestPurpose = 'refresh'): Promise<boolean> {
		const now = this.clock();
		const minuteKey = `${KEY_PREFIX}:steam:minute:${Math.floor(now / MINUTE_MS)}`;
		const dayKey = `${KEY_PREFIX}:steam:day:${Math.floor(now / DAY_MS)}`;
		const minuteLimit = steamRequestLimit(purpose, GAME_ICON_STEAM_REQUESTS_PER_MINUTE);
		const dayLimit = steamRequestLimit(purpose, GAME_ICON_STEAM_REQUESTS_PER_DAY);
		// Refused without counting, so refused first fetches never eat into the share kept for refreshes.
		const [minuteRaw, dayRaw] = await this.kv.mget(minuteKey, dayKey);
		if (Number(minuteRaw ?? 0) >= minuteLimit || Number(dayRaw ?? 0) >= dayLimit) return false;
		if ((await this.increment(minuteKey, (2 * MINUTE_MS) / 1000)) > minuteLimit) return false;
		return (await this.increment(dayKey, (2 * DAY_MS) / 1000)) <= dayLimit;
	}

	private userWindow(userId: UserID): {carried: number; currentKey: string; previousKey: string} {
		const now = this.clock();
		const hour = Math.floor(now / HOUR_MS);
		return {
			carried: 1 - (now - hour * HOUR_MS) / HOUR_MS,
			currentKey: `${KEY_PREFIX}:user:${userId}:${hour}`,
			previousKey: `${KEY_PREFIX}:user:${userId}:${hour - 1}`,
		};
	}

	/** Creates the counter with its expiry if absent (atomically), then increments it; `INCR` keeps the expiry. */
	private async increment(key: string, ttlSeconds: number): Promise<number> {
		await this.kv.set(key, '0', 'EX', ttlSeconds, 'NX');
		return this.kv.incr(key);
	}
}
