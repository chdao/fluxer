// SPDX-License-Identifier: AGPL-3.0-or-later

import {createUserID, type UserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import {gameIconStorageKey} from '@app/api/game_icons/GameIconService';
import {GameIconUrlRefused} from '@app/api/game_icons/SteamIconFetcher';
import {
	HADES_APP_ID,
	HADES_COMMUNITY_ICON,
	HADES_LIBRARY_CAPSULE,
	jsonAnswer,
	metadataFor,
	testImage,
} from '@app/api/game_icons/tests/FakeSteam';
import {
	coverRequests,
	createServiceKit,
	expectedCoverHash,
	iconRequests,
	iconRow,
	RecordingLogger,
	requestedAppId,
	type ServiceKit,
	serialiseLogEntry,
	steamAnswersIconFor,
	steamIconBytes,
	withCommunityIcon,
} from '@app/api/game_icons/tests/GameIconServiceKit';
import {findLaneForTask, validateLaneCompleteness} from '@app/api/worker/WorkerLaneConfig';
import {workerTasks} from '@app/api/worker/WorkerTaskRegistry';
import {
	GAME_ICON_BUDGET_EMPTY_RETRY_MS,
	GAME_ICON_NONE_RECHECK_MS,
	GAME_ICON_OK_RECHECK_MS,
	GAME_ICON_STEAM_REQUESTS_PER_DAY,
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE,
	GAME_ICON_USER_FETCHES_PER_HOUR,
	GAME_ICON_VALIDATION_BUDGET_MS,
} from '@fluxer/constants/src/GameIconConstants';
import {afterAll, afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const START = Date.UTC(2026, 10, 28);
/** A user-triggered first fetch may use two thirds of the instance's minute budget. */
const FIRST_FETCHES_PER_MINUTE = Math.floor((GAME_ICON_STEAM_REQUESTS_PER_MINUTE * 2) / 3);
const HADES = BigInt(HADES_APP_ID);

const ALICE = createUserID(900_000_000_000_000_001n);
const BOB = createUserID(900_000_000_000_000_002n);
const USER_IDS: Array<UserID> = [ALICE, BOB];

/** Every service of this file logs here; the last test checks it for user and app ids together. */
const logger = new RecordingLogger();

function userNumber(n: number): UserID {
	const id = createUserID(910_000_000_000_000_000n + BigInt(n));
	USER_IDS.push(id);
	return id;
}

async function kit(options: {fetchingAllowed?: () => boolean} = {}): Promise<ServiceKit> {
	return createServiceKit({logger, ...options});
}

async function expectedHash(): Promise<string> {
	return (await encodeGameIcon(await steamIconBytes())).hash;
}

function later(ms: number): void {
	vi.setSystemTime(Date.now() + ms);
}

describe('GameIconService', () => {
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
		vi.setSystemTime(START);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('hits', () => {
		it('ok_hit_answers_icon_without_steam', async () => {
			const k = await kit();
			await k.repository.upsert(iconRow(HADES, {next_check_at: new Date(START + DAY_MS)}));
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash: '3f9c0a7d12e4b8a6',
			});
			expect(k.steamRequests()).toBe(0);
			expect(k.worker.jobs).toHaveLength(0);
		});

		it('none_and_blocked_hits_answer_null_without_steam', async () => {
			const k = await kit();
			await k.repository.upsert(
				iconRow(1n, {state: 'none', hash: null, steam_icon: null, next_check_at: new Date(START + DAY_MS)}),
			);
			await k.repository.upsert(iconRow(2n, {state: 'blocked', next_check_at: null}));
			expect(await k.service.resolveForValidation(ALICE, 1)).toBeNull();
			expect(await k.service.resolveForValidation(ALICE, 2)).toBeNull();
			expect(k.steamRequests()).toBe(0);
			expect(k.worker.jobs).toHaveLength(0);
		});

		it('failed_before_retry_answers_null_without_steam', async () => {
			const k = await kit();
			await k.repository.upsert(
				iconRow(HADES, {state: 'failed', hash: null, failures: 2, next_check_at: new Date(START + HOUR_MS)}),
			);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(k.steamRequests()).toBe(0);
			expect(k.worker.jobs).toHaveLength(0);
		});

		it('out_of_range_app_id_answers_null_without_steam', async () => {
			const k = await kit();
			for (const id of [0, -1, 1.5, 4_294_967_296, Number.NaN]) {
				expect(await k.service.resolveForValidation(ALICE, id)).toBeNull();
				expect(await k.service.lookupStored(id)).toBeNull();
			}
			expect(k.steamRequests()).toBe(0);
		});
	});

	describe('misses', () => {
		it('miss_fetches_stores_and_answers_icon', async () => {
			const k = await kit();
			const hash = await expectedHash();
			// The cover is fetched after the icon row is written; a quick one is in the first answer too.
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});
			await k.service.whenIdle();
			expect(await k.service.lookupStored(HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});
			expect(k.unfurler.requests).toHaveLength(1);
			expect(iconRequests(k)).toHaveLength(1);
			// The icon and the cover.
			expect(coverRequests(k)).toHaveLength(1);
			expect(k.storage.uploadObjectSpy).toHaveBeenCalledTimes(2);
			expect(k.storage.uploadObjectSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					bucket: Config.s3.buckets.cdn,
					key: `game-icons/steam/${hash}`,
					contentType: 'image/webp',
				}),
			);
			expect(gameIconStorageKey(hash)).toBe(`game-icons/steam/${hash}`);
			const row = await k.repository.get('steam', HADES);
			expect(row).toMatchObject({
				state: 'ok',
				hash,
				steam_icon: HADES_COMMUNITY_ICON,
				failures: 0,
				checked_at: new Date(START),
				next_check_at: new Date(START + GAME_ICON_OK_RECHECK_MS),
				retired_hash: null,
			});
		});

		it('two_validations_cause_one_fetch', async () => {
			const k = await kit();
			const hash = await expectedHash();
			const [alice, bob] = await Promise.all([
				k.service.resolveForValidation(ALICE, HADES_APP_ID),
				k.service.resolveForValidation(BOB, HADES_APP_ID),
			]);
			// Bob joins Alice's flight, cover wait included.
			const cover = await expectedCoverHash();
			expect(alice).toEqual({source: 'steam', hash, cover});
			expect(bob).toEqual({source: 'steam', hash, cover});
			await k.service.whenIdle();
			expect(k.unfurler.requests).toHaveLength(1);
			expect(iconRequests(k)).toHaveLength(1);
		});

		it('two_processes_cause_one_fetch_through_the_lock', async () => {
			vi.useRealTimers();
			const first = await kit();
			const second = await createServiceKit({logger, kv: first.kv});
			const hash = await expectedHash();
			// The first process's Steam is slow enough that the second finds the lock taken.
			first.unfurler.answerWith(
				(request) => new Promise((resolve) => setTimeout(() => resolve(steamAnswersIconFor(request)), 200)),
			);
			const [a, b] = await Promise.all([
				first.service.resolveForValidation(ALICE, HADES_APP_ID),
				second.service.resolveForValidation(BOB, HADES_APP_ID),
			]);
			expect(a).toEqual({source: 'steam', hash, cover: await expectedCoverHash()});
			// The second process polls for the row: it may find it with its cover already.
			expect(b).toMatchObject({source: 'steam', hash});
			await first.service.whenIdle();
			// The lookup, the icon and the cover.
			expect(first.steamRequests() + second.steamRequests()).toBe(3);
			expect(second.steamRequests()).toBe(0);
			// A third process that read the miss before the row existed finds it under the lock and fetches nothing.
			const third = await createServiceKit({logger, kv: first.kv});
			third.lru.set('steam', HADES, null);
			expect(await third.service.resolveForValidation(BOB, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});
			expect(third.steamRequests()).toBe(0);
		});

		it('slow_fetch_answers_without_icon_within_budget', async () => {
			const k = await kit();
			const hash = await expectedHash();
			k.unfurler.answerWith(
				(request) => new Promise((resolve) => setTimeout(() => resolve(steamAnswersIconFor(request)), 3_000)),
			);
			let settled = false;
			const answer = k.service.resolveForValidation(ALICE, HADES_APP_ID).finally(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(GAME_ICON_VALIDATION_BUDGET_MS - 1);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(100);
			expect(settled).toBe(true);
			expect(await answer).toBeNull();
			expect(Date.now() - START).toBeLessThanOrEqual(1_600);

			await vi.advanceTimersByTimeAsync(3_000);
			await k.service.whenIdle();
			expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'ok', hash});
			expect(await k.service.resolveForValidation(BOB, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});
			expect(k.unfurler.requests).toHaveLength(1);
		});

		it('icon_errors_answer_null_and_never_throw', async () => {
			const k = await kit();
			k.unfurler.answerWith(() => {
				throw new Error('socket hang up');
			});
			expect(await k.service.resolveForValidation(ALICE, 10)).toBeNull();
			expect(await k.repository.get('steam', 10n)).toMatchObject({state: 'failed', failures: 1});

			k.unfurler.answerWith((request) => steamAnswersIconFor(request));
			k.media.answerWith(() => ({
				format: 'jpeg',
				content_type: 'image/jpeg',
				content_hash: 'x',
				size: 4,
				width: 32,
				height: 32,
				animated: false,
				nsfw: false,
				base64: Buffer.from('nope').toString('base64'),
			}));
			expect(await k.service.resolveForValidation(ALICE, 11)).toBeNull();
			expect(await k.repository.get('steam', 11n)).toMatchObject({state: 'failed', failures: 1, hash: null});

			k.storage.configure({shouldFailUpload: true});
			k.media.answerWith(async () => metadataFor(await steamIconBytes()));
			expect(await k.service.resolveForValidation(ALICE, 12)).toBeNull();
			expect(await k.repository.get('steam', 12n)).toMatchObject({state: 'failed', failures: 1});
		});

		it('encoder_rejection_and_refused_url_are_failed_never_none', async () => {
			const k = await createServiceKit({
				logger,
				encode: () => Promise.reject(new Error('VipsJpeg: premature end of JPEG image')),
			});
			expect(await k.service.resolveForValidation(ALICE, 20)).toBeNull();
			expect(await k.repository.get('steam', 20n)).toMatchObject({state: 'failed', failures: 1, hash: null});
			expect(k.storage.uploadObjectSpy).not.toHaveBeenCalled();

			vi.spyOn(k.fetcher, 'lookup').mockRejectedValueOnce(new GameIconUrlRefused('steam app id out of range'));
			expect(await k.service.resolveForValidation(ALICE, 21)).toBeNull();
			expect(await k.repository.get('steam', 21n)).toMatchObject({state: 'failed', failures: 1});

			vi.spyOn(k.fetcher, 'fetchImage').mockRejectedValueOnce(new GameIconUrlRefused('not 40 hex'));
			expect(await k.service.resolveForValidation(ALICE, 22)).toBeNull();
			expect(await k.repository.get('steam', 22n)).toMatchObject({state: 'failed', failures: 1});

			// The same rejections through the worker's refresh are failures too, never an unhandled rejection.
			later(HOUR_MS);
			expect(await k.service.refresh(20)).toMatchObject({state: 'failed', failures: 2});
		});

		it('lookup_stored_never_fetches', async () => {
			const k = await kit();
			expect(await k.service.lookupStored(HADES_APP_ID)).toBeNull();
			expect(k.steamRequests()).toBe(0);
			expect(await k.repository.get('steam', HADES)).toBeNull();
			await k.repository.upsert(iconRow(7n, {next_check_at: new Date(START - DAY_MS)}));
			expect(await k.service.lookupStored(7)).toEqual({source: 'steam', hash: '3f9c0a7d12e4b8a6'});
			expect(k.steamRequests()).toBe(0);
			expect(k.worker.jobs).toHaveLength(0);
		});

		it('fetching_not_allowed_makes_no_steam_request', async () => {
			const k = await kit({fetchingAllowed: () => false});
			await k.repository.upsert(iconRow(7n, {next_check_at: new Date(START - DAY_MS)}));
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(await k.service.resolveForValidation(ALICE, 7)).toEqual({source: 'steam', hash: '3f9c0a7d12e4b8a6'});
			await k.service.refresh(7);
			expect(k.steamRequests()).toBe(0);
			expect(k.worker.jobs).toHaveLength(0);
			expect(await k.repository.get('steam', HADES)).toBeNull();
		});
	});

	describe('lifetimes', () => {
		it('ok_past_30_days_queues_refresh_and_answers_current', async () => {
			const k = await kit();
			await k.service.resolveForValidation(ALICE, HADES_APP_ID);
			await k.service.whenIdle();
			const hash = await expectedHash();
			const requests = k.steamRequests();
			later(GAME_ICON_OK_RECHECK_MS - MINUTE_MS);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});
			expect(k.worker.jobs).toHaveLength(0);
			later(2 * MINUTE_MS);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});
			expect(await k.service.resolveForValidation(BOB, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});
			expect(k.worker.byTask('refreshGameIcon')).toEqual([
				{taskType: 'refreshGameIcon', payload: {source: 'steam', app_id: String(HADES_APP_ID)}, options: undefined},
			]);
			expect(k.steamRequests()).toBe(requests);
		});

		it('none_rechecked_after_7_days', async () => {
			const k = await kit();
			k.unfurler.answerWith((request) => steamAnswersIconFor(request, {success: 15}));
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(await k.repository.get('steam', HADES)).toMatchObject({
				state: 'none',
				hash: null,
				failures: 0,
				next_check_at: new Date(START + GAME_ICON_NONE_RECHECK_MS),
			});
			expect(iconRequests(k)).toHaveLength(0);
			later(GAME_ICON_NONE_RECHECK_MS - MINUTE_MS);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(k.worker.jobs).toHaveLength(0);
			expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({state: 'none'});
			expect(k.unfurler.requests).toHaveLength(1);

			later(2 * MINUTE_MS);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(k.worker.byTask('refreshGameIcon')).toHaveLength(1);
			k.unfurler.answerWith((request) => steamAnswersIconFor(request));
			expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({state: 'ok', hash: await expectedHash()});
			expect(k.unfurler.requests).toHaveLength(2);
		});

		it('failed_retries_after_1h_2h_4h_capped_24h', async () => {
			const k = await kit();
			k.unfurler.answerWith(() => jsonAnswer('{}', 503));
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			const waits: Array<number> = [];
			let row = await k.repository.get('steam', HADES);
			for (let attempt = 0; attempt < 7; attempt++) {
				expect(row).toMatchObject({state: 'failed', hash: null, failures: attempt + 1});
				const wait = row!.next_check_at!.getTime() - Date.now();
				waits.push(wait);
				later(wait - 1);
				expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({failures: attempt + 1});
				later(1);
				row = await k.service.refresh(HADES_APP_ID);
			}
			expect(waits).toEqual([1, 2, 4, 8, 16, 24, 24].map((hours) => hours * HOUR_MS));
			expect(k.unfurler.requests).toHaveLength(8);

			// Due again: a validation queues the retry and still answers without an icon.
			later(DAY_MS);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(k.worker.byTask('refreshGameIcon')).toHaveLength(1);
			k.unfurler.answerWith((request) => steamAnswersIconFor(request));
			expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({state: 'ok', failures: 0});
		});

		it('blocked_is_never_rechecked', async () => {
			const k = await kit();
			await k.repository.upsert(iconRow(HADES, {state: 'blocked', next_check_at: new Date(START - DAY_MS)}));
			later(400 * DAY_MS);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(await k.service.lookupStored(HADES_APP_ID)).toBeNull();
			expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({state: 'blocked'});
			expect(await k.service.sweep()).toEqual({retiredDeleted: 0, unusedDeleted: 0});
			expect(await k.service.refreshDue()).toEqual({refreshesQueued: 0});
			expect(k.steamRequests()).toBe(0);
			expect(k.worker.jobs).toHaveLength(0);
		});

		it('changed_community_icon_stores_new_hash_and_retires_old', async () => {
			const k = await kit();
			const old = iconRow(HADES, {
				hash: '00000000aaaaaaaa',
				steam_icon: '1111111111111111111111111111111111111111',
				next_check_at: new Date(START - MINUTE_MS),
			});
			await k.repository.upsert(old);
			const hash = await expectedHash();
			const row = await k.service.refresh(HADES_APP_ID);
			expect(row).toMatchObject({
				state: 'ok',
				hash,
				steam_icon: HADES_COMMUNITY_ICON,
				retired_hash: '00000000aaaaaaaa',
				retired_at: new Date(START),
				next_check_at: new Date(START + GAME_ICON_OK_RECHECK_MS),
			});
			expect(await k.repository.get('steam', HADES)).toEqual(row);
			expect(iconRequests(k)).toHaveLength(1);
			expect(k.storage.uploadObjectSpy).toHaveBeenCalledWith(
				expect.objectContaining({key: `game-icons/steam/${hash}`}),
			);
			// The old row object, still held by the LRU of another reader, is untouched.
			expect(old.hash).toBe('00000000aaaaaaaa');
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash,
				cover: await expectedCoverHash(),
			});

			// A second change before the sweep ran: the older retired blob is queued for deletion at once.
			k.unfurler.answerWith((request) =>
				steamAnswersIconFor(request, withCommunityIcon('2222222222222222222222222222222222222222')),
			);
			k.media.answerWith(async () => metadataFor(await testImage(48, 48, 'png')));
			later(GAME_ICON_OK_RECHECK_MS);
			const next = await k.service.refresh(HADES_APP_ID);
			expect(next?.retired_hash).toBe(hash);
			expect(k.deletions.queued.map((item) => item.s3Key)).toEqual(['game-icons/steam/00000000aaaaaaaa']);
		});

		it('unchanged_community_icon_fetches_no_image', async () => {
			const k = await kit();
			const current = iconRow(HADES, {
				checked_at: new Date(START - GAME_ICON_OK_RECHECK_MS),
				next_check_at: new Date(START - MINUTE_MS),
				cover_hash: '5e1fa0c2b3d4e5f6',
				steam_cover: HADES_LIBRARY_CAPSULE,
			});
			await k.repository.upsert(current);
			for (const hash of [current.hash!, current.cover_hash!]) {
				await k.storage.uploadObject({
					bucket: Config.s3.buckets.cdn,
					key: gameIconStorageKey(hash),
					body: new Uint8Array([1]),
				});
			}
			k.storage.uploadObjectSpy.mockClear();
			const row = await k.service.refresh(HADES_APP_ID);
			expect(k.unfurler.requests).toHaveLength(1);
			expect(iconRequests(k)).toHaveLength(0);
			expect(k.storage.uploadObjectSpy).not.toHaveBeenCalled();
			expect(row).toEqual({
				...current,
				checked_at: new Date(START),
				next_check_at: new Date(START + GAME_ICON_OK_RECHECK_MS),
			});
		});

		it('refresh_of_ok_row_that_fails_keeps_the_icon', async () => {
			const k = await kit();
			await k.repository.upsert(iconRow(HADES, {next_check_at: new Date(START - MINUTE_MS)}));
			k.unfurler.answerWith(() => jsonAnswer('{}', 502));
			expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({
				state: 'ok',
				hash: '3f9c0a7d12e4b8a6',
				failures: 1,
				next_check_at: new Date(START + HOUR_MS),
			});
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({
				source: 'steam',
				hash: '3f9c0a7d12e4b8a6',
			});
		});
	});

	describe('budgets', () => {
		it('twenty_first_new_app_in_an_hour_starts_no_fetch', async () => {
			const k = await kit();
			// Spread over 42 minutes so the instance budget (30 a minute) is never the limit here.
			for (let app = 1; app <= GAME_ICON_USER_FETCHES_PER_HOUR; app++) {
				expect(await k.service.resolveForValidation(ALICE, 100 + app)).not.toBeNull();
				later(2 * MINUTE_MS);
			}
			expect(k.unfurler.requests).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR);
			expect(await k.service.resolveForValidation(ALICE, 999)).toBeNull();
			expect(k.unfurler.requests).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR);
			expect(await k.repository.get('steam', 999n)).toBeNull();
			// Cached ids do not count, and the 21st id still does not slip through on a retry.
			expect(await k.service.resolveForValidation(ALICE, 101)).not.toBeNull();
			expect(await k.service.resolveForValidation(ALICE, 999)).toBeNull();
			expect(k.unfurler.requests).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR);
			// Another user's budget is their own.
			expect(await k.service.resolveForValidation(BOB, 999)).not.toBeNull();
			expect(k.unfurler.requests.map(requestedAppId).at(-1)).toBe(999);
		});

		it('own_old_none_rows_cannot_queue_more_than_the_user_budget', async () => {
			// An account cycling games it played long ago (every row due for its 7-day re-check) would otherwise
			// queue one refresh per id without ever touching its own budget.
			const k = await kit();
			const rows = 2 * GAME_ICON_USER_FETCHES_PER_HOUR + 10;
			for (let app = 1; app <= rows; app++) {
				await k.repository.upsert(
					iconRow(BigInt(app), {state: 'none', hash: null, next_check_at: new Date(START - MINUTE_MS)}),
				);
			}
			for (let app = 1; app <= rows; app++) expect(await k.service.resolveForValidation(ALICE, app)).toBeNull();
			const jobs = k.worker.byTask('refreshGameIcon');
			expect(jobs).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR);
			// The job names the app only, never the user.
			expect(jobs.every((job) => Object.keys(job.payload).sort().join() === 'app_id,source')).toBe(true);
			// Her budget is spent for new games too, and a refused re-check did not count.
			expect(await k.budget.peekUserFetch(ALICE)).toBe(false);
			// Someone else playing one of those games still has their own budget.
			expect(await k.service.resolveForValidation(BOB, rows)).toBeNull();
			expect(k.worker.byTask('refreshGameIcon')).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR + 1);
			// A due `ok` row is refreshed whatever the budget: it costs the player nothing new.
			await k.repository.upsert(iconRow(BigInt(rows + 1), {next_check_at: new Date(START - MINUTE_MS)}));
			expect(await k.service.resolveForValidation(ALICE, rows + 1)).not.toBeNull();
			expect(k.worker.byTask('refreshGameIcon')).toHaveLength(GAME_ICON_USER_FETCHES_PER_HOUR + 2);
			expect(k.steamRequests()).toBe(0);
		});

		it('refreshes_of_non_ok_rows_use_the_first_fetch_share', async () => {
			// However many re-checks of `none` and `failed` rows are queued, they leave the third of each window
			// that is kept for refreshing the icons people already see.
			const k = await kit();
			k.unfurler.answerWith((request) => steamAnswersIconFor(request, {visible: false}));
			const rows = GAME_ICON_STEAM_REQUESTS_PER_MINUTE;
			for (let app = 1; app <= rows; app++) {
				const state = app % 2 === 0 ? 'none' : 'failed';
				await k.repository.upsert(
					iconRow(BigInt(app), {
						state,
						hash: null,
						failures: state === 'failed' ? 1 : 0,
						next_check_at: new Date(START),
					}),
				);
				await k.service.refresh(app);
			}
			expect(k.unfurler.requests).toHaveLength(FIRST_FETCHES_PER_MINUTE);
			// The refresh third is untouched: an `ok` row still gets its re-check.
			await k.repository.upsert(iconRow(100n, {next_check_at: new Date(START)}));
			expect(await k.service.refresh(100)).toMatchObject({state: 'none'});
			expect(k.unfurler.requests).toHaveLength(FIRST_FETCHES_PER_MINUTE + 1);
			let refreshRoom = 0;
			while (await k.budget.takeSteamRequest('refresh')) refreshRoom++;
			expect(refreshRoom).toBe(GAME_ICON_STEAM_REQUESTS_PER_MINUTE - FIRST_FETCHES_PER_MINUTE - 1);
		});

		it('instance_budget_31st_request_in_a_minute_is_refused', async () => {
			const k = await kit();
			// `none` answers make one Steam request per app. First fetches may use two thirds of the minute.
			k.unfurler.answerWith((request) => steamAnswersIconFor(request, {visible: false}));
			for (let app = 1; app <= FIRST_FETCHES_PER_MINUTE; app++) {
				expect(await k.service.resolveForValidation(userNumber(app), app)).toBeNull();
				expect((await k.repository.get('steam', BigInt(app)))?.state).toBe('none');
			}
			expect(await k.service.resolveForValidation(userNumber(21), 21)).toBeNull();
			expect(k.unfurler.requests).toHaveLength(FIRST_FETCHES_PER_MINUTE);
			expect(await k.repository.get('steam', 21n)).toMatchObject({
				state: 'failed',
				failures: 0,
				next_check_at: new Date(START + GAME_ICON_BUDGET_EMPTY_RETRY_MS),
			});

			// Refreshes of `ok` rows may use the rest of the minute, up to the 30th request. (Steam now says the
			// game is invisible, so each costs the lookup only.)
			for (let app = 50; app < 50 + GAME_ICON_STEAM_REQUESTS_PER_MINUTE - FIRST_FETCHES_PER_MINUTE; app++) {
				await k.repository.upsert(iconRow(BigInt(app), {next_check_at: new Date(START)}));
				expect(await k.service.refresh(app)).toMatchObject({state: 'none'});
			}
			expect(k.unfurler.requests).toHaveLength(GAME_ICON_STEAM_REQUESTS_PER_MINUTE);

			// The 31st is refused: a failed row keeps its failure count; an ok row keeps its icon.
			await k.repository.upsert(
				iconRow(40n, {state: 'failed', hash: null, failures: 3, next_check_at: new Date(START)}),
			);
			await k.repository.upsert(iconRow(41n, {next_check_at: new Date(START)}));
			expect(await k.service.refresh(40)).toMatchObject({
				state: 'failed',
				failures: 3,
				next_check_at: new Date(START + GAME_ICON_BUDGET_EMPTY_RETRY_MS),
			});
			expect(await k.service.refresh(41)).toMatchObject({
				state: 'ok',
				hash: '3f9c0a7d12e4b8a6',
				failures: 0,
				next_check_at: new Date(START + GAME_ICON_BUDGET_EMPTY_RETRY_MS),
			});
			expect(k.unfurler.requests).toHaveLength(GAME_ICON_STEAM_REQUESTS_PER_MINUTE);
		});

		it('instance_budget_3000th_request_of_the_day_is_the_last', async () => {
			const k = await kit();
			let granted = 0;
			for (let minute = 0; granted < GAME_ICON_STEAM_REQUESTS_PER_DAY; minute++) {
				vi.setSystemTime(START + minute * MINUTE_MS);
				for (let i = 0; i < GAME_ICON_STEAM_REQUESTS_PER_MINUTE; i++) {
					if (await k.budget.takeSteamRequest()) granted++;
				}
			}
			vi.setSystemTime(START + 20 * HOUR_MS);
			const now = Date.now();
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(k.steamRequests()).toBe(0);
			expect(await k.repository.get('steam', HADES)).toMatchObject({
				state: 'failed',
				failures: 0,
				next_check_at: new Date(now + GAME_ICON_BUDGET_EMPTY_RETRY_MS),
			});
		});

		it('image_request_counts_against_the_instance_budget', async () => {
			const k = await kit();
			for (let i = 0; i < FIRST_FETCHES_PER_MINUTE - 2; i++) await k.budget.takeSteamRequest();
			// The lookup takes the 19th token; the image is charged two and the 21st is past a first fetch's share.
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
			expect(k.unfurler.requests).toHaveLength(1);
			expect(iconRequests(k)).toHaveLength(0);
			expect(await k.repository.get('steam', HADES)).toMatchObject({
				state: 'failed',
				failures: 0,
				next_check_at: new Date(START + GAME_ICON_BUDGET_EMPTY_RETRY_MS),
			});
		});
	});

	describe('refresh task', () => {
		it('refresh_task_is_registered_and_runs_under_the_lock', async () => {
			expect(workerTasks.refreshGameIcon).toBeTypeOf('function');
			expect(workerTasks.sweepGameIcons).toBeTypeOf('function');
			const lane = findLaneForTask('clearNameplateWearers');
			expect(findLaneForTask('refreshGameIcon')).toBe(lane);
			expect(findLaneForTask('sweepGameIcons')).toBe(lane);
			expect(() => validateLaneCompleteness(workerTasks)).not.toThrow();

			const k = await kit();
			await k.repository.upsert(
				iconRow(HADES, {steam_icon: '1111111111111111111111111111111111111111', next_check_at: new Date(START - 1)}),
			);
			const rows = await Promise.all([k.service.refresh(HADES_APP_ID), k.service.refresh(HADES_APP_ID)]);
			expect(k.unfurler.requests).toHaveLength(1);
			expect(iconRequests(k)).toHaveLength(1);
			expect(rows.map((row) => row?.state)).toEqual(['ok', 'ok']);
			// A duplicate job delivered after the first finished finds the row fresh and fetches nothing.
			await k.service.refresh(HADES_APP_ID);
			expect(k.unfurler.requests).toHaveLength(1);
		});
	});

	describe('lock', () => {
		it('lock_is_renewed_while_a_slow_fetch_runs', async () => {
			const k = await kit();
			k.unfurler.answerWith(
				(request) => new Promise((resolve) => setTimeout(() => resolve(steamAnswersIconFor(request)), 45_000)),
			);
			const refresh = k.service.refresh(HADES_APP_ID);
			await vi.advanceTimersByTimeAsync(31_000);
			// Past the lock's 30 s, another process still finds it taken.
			expect(await k.kv.acquireLock(`game_icon:steam:${HADES_APP_ID}`, 'other', 30)).toBe(false);
			await vi.advanceTimersByTimeAsync(15_000);
			expect(await refresh).toMatchObject({state: 'ok'});
			expect(await k.kv.acquireLock(`game_icon:steam:${HADES_APP_ID}`, 'other', 30)).toBe(true);
		});

		it('late_finisher_that_lost_the_lock_discards_its_result', async () => {
			const k = await kit();
			const stale = iconRow(HADES, {
				steam_icon: '1111111111111111111111111111111111111111',
				next_check_at: new Date(START - 1),
			});
			await k.repository.upsert(stale);
			k.unfurler.answerWith(
				(request) => new Promise((resolve) => setTimeout(() => resolve(steamAnswersIconFor(request)), 3_000)),
			);
			const refresh = k.service.refresh(HADES_APP_ID);
			await vi.advanceTimersByTimeAsync(1_000);
			// The lock expired (say the process stalled) and another holder took it.
			await k.kv.del(`game_icon:steam:${HADES_APP_ID}`);
			expect(await k.kv.acquireLock(`game_icon:steam:${HADES_APP_ID}`, 'other', 30)).toBe(true);
			await vi.advanceTimersByTimeAsync(3_000);
			expect(await refresh).toEqual(stale);
			expect(await k.repository.get('steam', HADES)).toEqual(stale);
			// The blob it uploaded is left in place (the other holder may store the same bytes); nothing is deleted.
			expect(k.deletions.queued).toEqual([]);
			expect(await k.kv.get(`game_icon:steam:${HADES_APP_ID}`)).toBe('other');
		});
	});

	afterAll(() => {
		// Keeps the privacy check below honest: the services above did log fetches.
		expect(logger.entries.some((entry) => serialiseLogEntry(entry).includes(String(HADES_APP_ID)))).toBe(true);
	});

	it('logs_never_pair_user_and_app_id', () => {
		expect(logger.entries.length).toBeGreaterThan(0);
		for (const entry of logger.entries) {
			const text = serialiseLogEntry(entry);
			for (const userId of USER_IDS) expect(text).not.toContain(userId.toString());
		}
	});
});
