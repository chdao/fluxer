// SPDX-License-Identifier: AGPL-3.0-or-later

import {createUserID} from '@app/api/BrandedTypes';
import {GameIconBudget} from '@app/api/game_icons/GameIconBudget';
import {
	GAME_ICON_STEAM_REQUESTS_PER_DAY,
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE,
	GAME_ICON_USER_FETCHES_PER_HOUR,
} from '@fluxer/constants/src/GameIconConstants';
import {MockKVProvider} from '@pkgs/kv_client/src/testing/MockKVProvider';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** A UTC midnight, so every window starts with the test. */
const START = Date.UTC(2026, 10, 28);

const ALICE = createUserID(900_000_000_000_000_001n);
const BOB = createUserID(900_000_000_000_000_002n);

function setup(): GameIconBudget {
	return new GameIconBudget(new MockKVProvider(), () => Date.now());
}

async function takeUser(budget: GameIconBudget, userId: typeof ALICE, times: number): Promise<Array<boolean>> {
	const results: Array<boolean> = [];
	for (let i = 0; i < times; i++) results.push(await budget.takeUserFetch(userId));
	return results;
}

describe('GameIconBudget', () => {
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date']});
		vi.setSystemTime(START);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('user_budget_is_20_per_hour_and_per_user', async () => {
		const budget = setup();
		const results = await takeUser(budget, ALICE, GAME_ICON_USER_FETCHES_PER_HOUR + 1);
		expect(results.filter(Boolean)).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR);
		expect(results.at(-1)).toBe(false);
		expect(await budget.takeUserFetch(BOB)).toBe(true);
	});

	it('user_budget_slides_rather_than_resetting_at_the_hour', async () => {
		const budget = setup();
		vi.setSystemTime(START + 59 * MINUTE_MS);
		expect((await takeUser(budget, ALICE, GAME_ICON_USER_FETCHES_PER_HOUR)).every(Boolean)).toBe(true);
		// One minute later a new fixed window would have opened; the previous hour still weighs almost fully.
		vi.setSystemTime(START + 61 * MINUTE_MS);
		expect(await budget.takeUserFetch(ALICE)).toBe(false);
		// Two hours later the spent hour no longer counts.
		vi.setSystemTime(START + 3 * HOUR_MS);
		expect((await takeUser(budget, ALICE, GAME_ICON_USER_FETCHES_PER_HOUR)).every(Boolean)).toBe(true);
	});

	it('concurrent_user_takes_cannot_exceed_the_budget', async () => {
		const budget = setup();
		const results = await Promise.all(Array.from({length: 50}, () => budget.takeUserFetch(ALICE)));
		expect(results.filter(Boolean)).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR);
	});

	it('steam_budget_is_30_per_minute', async () => {
		const budget = setup();
		const results = await Promise.all(
			Array.from({length: GAME_ICON_STEAM_REQUESTS_PER_MINUTE + 5}, () => budget.takeSteamRequest()),
		);
		expect(results.filter(Boolean)).toHaveLength(GAME_ICON_STEAM_REQUESTS_PER_MINUTE);
		vi.setSystemTime(START + MINUTE_MS);
		expect(await budget.takeSteamRequest()).toBe(true);
	});

	it('steam_budget_is_3000_per_utc_day', async () => {
		const budget = setup();
		let granted = 0;
		for (let minute = 0; granted < GAME_ICON_STEAM_REQUESTS_PER_DAY; minute++) {
			vi.setSystemTime(START + minute * MINUTE_MS);
			for (let i = 0; i < GAME_ICON_STEAM_REQUESTS_PER_MINUTE; i++) {
				if (await budget.takeSteamRequest()) granted++;
			}
		}
		expect(granted).toBe(GAME_ICON_STEAM_REQUESTS_PER_DAY);
		vi.setSystemTime(START + 23 * HOUR_MS);
		expect(await budget.takeSteamRequest()).toBe(false);
		vi.setSystemTime(START + DAY_MS);
		expect(await budget.takeSteamRequest()).toBe(true);
	});

	it('first_fetches_use_at_most_two_thirds_of_the_instance_budget', async () => {
		const budget = setup();
		const minuteShare = Math.floor((GAME_ICON_STEAM_REQUESTS_PER_MINUTE * 2) / 3);
		const firsts: Array<boolean> = [];
		for (let i = 0; i < 25; i++) firsts.push(await budget.takeSteamRequest('first_fetch'));
		expect(firsts.filter(Boolean)).toHaveLength(minuteShare);
		// Refreshes may still use the rest of the minute.
		const refreshes = await Promise.all(Array.from({length: 15}, () => budget.takeSteamRequest('refresh')));
		expect(refreshes.filter(Boolean)).toHaveLength(GAME_ICON_STEAM_REQUESTS_PER_MINUTE - minuteShare);
	});

	it('concurrent_first_fetches_never_pass_their_share', async () => {
		const budget = setup();
		const minuteShare = Math.floor((GAME_ICON_STEAM_REQUESTS_PER_MINUTE * 2) / 3);
		const firsts = await Promise.all(Array.from({length: 40}, () => budget.takeSteamRequest('first_fetch')));
		expect(firsts.filter(Boolean)).toHaveLength(minuteShare);
	});

	it('first_fetches_stop_at_two_thirds_of_the_day', async () => {
		const budget = setup();
		const dayShare = Math.floor((GAME_ICON_STEAM_REQUESTS_PER_DAY * 2) / 3);
		let granted = 0;
		for (let minute = 0; granted < dayShare; minute++) {
			vi.setSystemTime(START + minute * MINUTE_MS);
			for (let i = 0; i < 20; i++) if (await budget.takeSteamRequest('first_fetch')) granted++;
		}
		expect(granted).toBe(dayShare);
		vi.setSystemTime(START + 20 * HOUR_MS);
		expect(await budget.takeSteamRequest('first_fetch')).toBe(false);
		expect(await budget.takeSteamRequest('refresh')).toBe(true);
	});

	it('peek_user_fetch_reads_without_taking', async () => {
		const budget = setup();
		for (let i = 0; i < GAME_ICON_USER_FETCHES_PER_HOUR - 1; i++) await budget.takeUserFetch(ALICE);
		expect(await budget.peekUserFetch(ALICE)).toBe(true);
		expect(await budget.peekUserFetch(ALICE)).toBe(true);
		expect(await budget.takeUserFetch(ALICE)).toBe(true);
		expect(await budget.peekUserFetch(ALICE)).toBe(false);
	});

	it('every_counter_has_an_expiry_even_if_a_separate_expire_would_fail', async () => {
		const kv = new MockKVProvider();
		vi.spyOn(kv, 'expire').mockRejectedValue(new Error('connection reset'));
		const budget = new GameIconBudget(kv, () => Date.now());
		expect(await budget.takeUserFetch(ALICE)).toBe(true);
		expect(await budget.takeSteamRequest()).toBe(true);
		const keys = await kv.scan('game_icon_budget:*', 100);
		expect(keys.length).toBeGreaterThanOrEqual(3);
		for (const key of keys) expect(await kv.ttl(key), key).toBeGreaterThan(0);
	});
});
