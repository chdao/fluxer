// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The review's safety cases (2026-11-28): blobs that rows point at are never lost, a discarded fetch hands
 * out nothing, over-budget traffic is cheap, the lock survives one KV error, and validation stays bounded
 * when KV hangs.
 */

import {createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import {gameIconStorageKey} from '@app/api/game_icons/GameIconService';
import {HADES_APP_ID, metadataFor, testImage} from '@app/api/game_icons/tests/FakeSteam';
import {
	createServiceKit,
	expectedCoverHash,
	iconRequests,
	iconRow,
	RecordingLogger,
	type ServiceKit,
	steamAnswersIconFor,
	steamIconBytes,
	withCommunityIcon,
} from '@app/api/game_icons/tests/GameIconServiceKit';
import {parseRefreshGameIconPayload} from '@app/api/worker/tasks/RefreshGameIcon';
import {
	GAME_ICON_OK_RECHECK_MS,
	GAME_ICON_RETIRED_KEEP_MS,
	GAME_ICON_USER_FETCHES_PER_HOUR,
	GAME_ICON_VALIDATION_BUDGET_MS,
} from '@fluxer/constants/src/GameIconConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';
import {MockKVProvider} from '@pkgs/kv_client/src/testing/MockKVProvider';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const START = Date.UTC(2026, 10, 28);
const HADES = BigInt(HADES_APP_ID);
const LOCK = `game_icon:steam:${HADES_APP_ID}`;
const ALICE = createUserID(900_000_000_000_000_001n);

const logger = new RecordingLogger();

async function kit(options: {kv?: IKVProvider} = {}): Promise<ServiceKit> {
	return createServiceKit({logger, ...options});
}

async function expectedHash(): Promise<string> {
	return (await encodeGameIcon(await steamIconBytes())).hash;
}

function slowSteam(k: ServiceKit, ms: number): void {
	k.unfurler.answerWith(
		(request) => new Promise((resolve) => setTimeout(() => resolve(steamAnswersIconFor(request)), ms)),
	);
}

describe('GameIconService safety', () => {
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
		vi.setSystemTime(START);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('blobs', () => {
		it('discarded_result_leaves_its_blob_and_the_sweep_collects_it_only_if_unreferenced', async () => {
			const k = await kit();
			slowSteam(k, 3_000);
			const refresh = k.service.refresh(HADES_APP_ID);
			await vi.advanceTimersByTimeAsync(1_000);
			await k.kv.del(LOCK);
			await k.kv.acquireLock(LOCK, 'other', 30);
			await vi.advanceTimersByTimeAsync(3_000);
			await refresh;
			const hash = await expectedHash();
			expect(k.deletions.queued).toEqual([]);
			expect(await k.storage.getObjectMetadata(Config.s3.buckets.cdn, gameIconStorageKey(hash))).not.toBeNull();

			// The other holder stored the same bytes and wrote the row: the sweep must keep the blob.
			await k.repository.upsert(iconRow(HADES, {hash, next_check_at: new Date(START + DAY_MS * 60)}));
			vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS);
			await k.service.sweep();
			expect(k.deletions.queued).toEqual([]);
		});

		it('orphaned_blob_no_row_uses_is_collected_after_7_days', async () => {
			const k = await kit();
			slowSteam(k, 3_000);
			const refresh = k.service.refresh(HADES_APP_ID);
			await vi.advanceTimersByTimeAsync(1_000);
			await k.kv.del(LOCK);
			await k.kv.acquireLock(LOCK, 'other', 30);
			await vi.advanceTimersByTimeAsync(3_000);
			await refresh;
			const hash = await expectedHash();
			vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS - 1);
			await k.service.sweep();
			expect(k.deletions.queued).toEqual([]);
			vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS + 5_000);
			await k.service.sweep();
			// The discarded fetch uploaded the icon and the cover: both are collected.
			expect(k.deletions.queued.map((item) => item.s3Key).sort()).toEqual(
				[gameIconStorageKey(hash), gameIconStorageKey(await expectedCoverHash())].sort(),
			);
			// Collected once.
			await k.service.sweep();
			expect(k.deletions.queued).toHaveLength(2);
		});

		it('unchanged_icon_refresh_reuploads_a_missing_blob', async () => {
			const k = await kit();
			const hash = await expectedHash();
			// The row says ok/H, but the blob is gone (deleted by a race the queue lost).
			await k.repository.upsert(iconRow(HADES, {hash, next_check_at: new Date(START - 1)}));
			const row = await k.service.refresh(HADES_APP_ID);
			expect(iconRequests(k)).toHaveLength(1);
			expect(await k.storage.getObjectMetadata(Config.s3.buckets.cdn, gameIconStorageKey(hash))).not.toBeNull();
			expect(row).toMatchObject({state: 'ok', hash, retired_hash: null});
		});

		it('displaced_retired_blob_waits_its_7_days', async () => {
			const k = await kit();
			// Retired one day ago; the icon changes again now.
			await k.repository.upsert(
				iconRow(HADES, {
					hash: '00000000aaaaaaaa',
					steam_icon: '1111111111111111111111111111111111111111',
					retired_hash: '00000000bbbbbbbb',
					retired_at: new Date(START - DAY_MS),
					next_check_at: new Date(START - 1),
				}),
			);
			const row = await k.service.refresh(HADES_APP_ID);
			expect(row?.retired_hash).toBe('00000000aaaaaaaa');
			expect(k.deletions.queued).toEqual([]);
			vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS - DAY_MS - 1);
			await k.service.sweep();
			expect(k.deletions.queued).toEqual([]);
			vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS - DAY_MS);
			await k.service.sweep();
			expect(k.deletions.queued.map((item) => item.s3Key)).toEqual(['game-icons/steam/00000000bbbbbbbb']);
		});

		it('displaced_retired_blob_already_7_days_old_is_queued_at_once', async () => {
			const k = await kit();
			await k.repository.upsert(
				iconRow(HADES, {
					hash: '00000000aaaaaaaa',
					steam_icon: '1111111111111111111111111111111111111111',
					retired_hash: '00000000bbbbbbbb',
					retired_at: new Date(START - GAME_ICON_RETIRED_KEEP_MS),
					next_check_at: new Date(START - 1),
				}),
			);
			await k.service.refresh(HADES_APP_ID);
			expect(k.deletions.queued.map((item) => item.s3Key)).toEqual(['game-icons/steam/00000000bbbbbbbb']);
		});
	});

	describe('discards', () => {
		it('discarded_miss_answers_null', async () => {
			const k = await kit();
			slowSteam(k, 1_000);
			const answer = k.service.resolveForValidation(ALICE, HADES_APP_ID);
			await vi.advanceTimersByTimeAsync(500);
			await k.kv.del(LOCK);
			await k.kv.acquireLock(LOCK, 'other', 30);
			await vi.advanceTimersByTimeAsync(600);
			expect(await answer).toBeNull();
			expect(await k.repository.get('steam', HADES)).toBeNull();
			// Nothing unwritten reaches this process's LRU either.
			expect(await k.service.lookupStored(HADES_APP_ID)).toBeNull();
		});

		it('one_extend_error_does_not_lose_the_lock', async () => {
			const k = await kit();
			slowSteam(k, 15_000);
			const extend = vi.spyOn(k.kv, 'extendLock').mockRejectedValueOnce(new Error('kv timeout'));
			const refresh = k.service.refresh(HADES_APP_ID);
			await vi.advanceTimersByTimeAsync(16_000);
			expect(await refresh).toMatchObject({state: 'ok', hash: await expectedHash()});
			expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'ok'});
			expect(extend.mock.calls.length).toBeGreaterThanOrEqual(2);
		});

		it('discard_releases_the_lock', async () => {
			const k = await kit();
			slowSteam(k, 1_000);
			// Every renewal errors: the holder cannot confirm the lock, so it discards, and it still releases.
			vi.spyOn(k.kv, 'extendLock').mockRejectedValue(new Error('kv down'));
			const refresh = k.service.refresh(HADES_APP_ID);
			await vi.advanceTimersByTimeAsync(1_100);
			await refresh;
			expect(await k.repository.get('steam', HADES)).toBeNull();
			expect(await k.kv.get(LOCK)).toBeNull();
		});
	});

	describe('cheap refusals', () => {
		it('over_budget_user_misses_take_no_lock_and_leave_the_lru_alone', async () => {
			const k = await kit();
			for (let i = 0; i < GAME_ICON_USER_FETCHES_PER_HOUR; i++) await k.budget.takeUserFetch(ALICE);
			await k.repository.upsert(iconRow(7n, {next_check_at: new Date(START + DAY_MS)}));
			expect(await k.service.resolveForValidation(ALICE, 7)).not.toBeNull();
			const cached = k.lru.size;
			const lock = vi.spyOn(k.kv, 'acquireLock');
			for (let app = 1000; app < 1100; app++) expect(await k.service.resolveForValidation(ALICE, app)).toBeNull();
			expect(lock).not.toHaveBeenCalled();
			expect(k.lru.size).toBe(cached);
			expect(k.lru.get('steam', 7n)).not.toBeUndefined();
			expect(k.steamRequests()).toBe(0);
		});

		it('hanging_kv_answers_within_the_validation_budget', async () => {
			const kv = new MockKVProvider();
			const k = await kit({kv});
			const never = () => new Promise<never>(() => {});
			vi.spyOn(kv, 'mget').mockImplementation(never);
			vi.spyOn(kv, 'get').mockImplementation(never);
			vi.spyOn(kv, 'acquireLock').mockImplementation(never);
			let settled = false;
			const answer = k.service.resolveForValidation(ALICE, HADES_APP_ID).finally(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(GAME_ICON_VALIDATION_BUDGET_MS);
			expect(settled).toBe(true);
			expect(await answer).toBeNull();
			// A later validation is not stuck behind the hung one forever.
			vi.mocked(kv.mget).mockRestore();
			vi.mocked(kv.get).mockRestore();
			vi.mocked(kv.acquireLock).mockRestore();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toMatchObject({source: 'steam'});
		});

		it('wait_for_row_gives_up_when_the_holder_never_writes', async () => {
			const k = await kit();
			// Another process holds the lock and never writes.
			await k.kv.acquireLock(LOCK, 'stalled', 30);
			let settled = false;
			const answer = k.service.resolveForValidation(ALICE, HADES_APP_ID).finally(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(GAME_ICON_VALIDATION_BUDGET_MS);
			expect(settled).toBe(true);
			expect(await answer).toBeNull();
			expect(k.steamRequests()).toBe(0);
			expect(await k.repository.get('steam', HADES)).toBeNull();
		});
	});

	describe('refresh payloads', () => {
		it('parse_refresh_payload_refuses_hostile_input', () => {
			expect(parseRefreshGameIconPayload({source: 'steam', app_id: '1145360'})).toBe(1145360);
			expect(parseRefreshGameIconPayload({source: 'steam', app_id: 4_294_967_295})).toBe(4_294_967_295);
			for (const payload of [
				{},
				{source: 'epic', app_id: '1'},
				{source: 'steam'},
				{source: 'steam', app_id: '0'},
				{source: 'steam', app_id: '4294967296'},
				{source: 'steam', app_id: '-1'},
				{source: 'steam', app_id: '1e3'},
				{source: 'steam', app_id: ' 12'},
				{source: 'steam', app_id: '12abc'},
				{source: 'steam', app_id: '0x10'},
				{source: 'steam', app_id: '99999999999999999999'},
				{source: 'steam', app_id: 1.5},
				{source: 'steam', app_id: Number.NaN},
				{source: 'steam', app_id: null},
				{source: 'steam', app_id: ['1']},
				{source: 'steam', app_id: {toString: () => '1'}},
				{source: ['steam'], app_id: '1'},
			]) {
				expect(parseRefreshGameIconPayload(payload as Record<string, unknown>), JSON.stringify(payload)).toBeNull();
			}
		});
	});

	it('changed_then_reverted_icon_never_deletes_the_served_blob', async () => {
		const k = await kit();
		const a = await expectedHash();
		await k.service.resolveForValidation(ALICE, HADES_APP_ID);
		// The icon changes to B ...
		k.unfurler.answerWith((request) =>
			steamAnswersIconFor(request, withCommunityIcon('2222222222222222222222222222222222222222')),
		);
		const bImage = await metadataFor(await testImage(48, 48, 'png'));
		k.media.answerWith(() => bImage);
		vi.setSystemTime(START + GAME_ICON_OK_RECHECK_MS);
		expect((await k.service.refresh(HADES_APP_ID))?.retired_hash).toBe(a);
		// ... and back to A a day later: A is served again and must survive both the swap and the sweep.
		k.unfurler.answerWith((request) => steamAnswersIconFor(request));
		k.media.answerWith(async () => metadataFor(await steamIconBytes()));
		vi.setSystemTime(START + 2 * GAME_ICON_OK_RECHECK_MS);
		const row = await k.service.refresh(HADES_APP_ID);
		expect(row?.hash).toBe(a);
		vi.setSystemTime(START + 2 * GAME_ICON_OK_RECHECK_MS + GAME_ICON_RETIRED_KEEP_MS);
		await k.service.sweep();
		expect(k.deletions.queued.map((item) => item.s3Key)).not.toContain(gameIconStorageKey(a));
	});
});
