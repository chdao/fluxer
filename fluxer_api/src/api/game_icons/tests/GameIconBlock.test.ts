// SPDX-License-Identifier: AGPL-3.0-or-later

import {createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import {GameIconBusyError, gameIconStorageKey} from '@app/api/game_icons/GameIconService';
import {HADES_APP_ID} from '@app/api/game_icons/tests/FakeSteam';
import {
	createServiceKit,
	expectedCoverHash,
	iconRow,
	RecordingLogger,
	steamAnswersIconFor,
	steamIconBytes,
} from '@app/api/game_icons/tests/GameIconServiceKit';
import {GAME_ICON_OK_RECHECK_MS} from '@fluxer/constants/src/GameIconConstants';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const START = Date.UTC(2026, 10, 28);
const HADES = BigInt(HADES_APP_ID);
const LOCK = `game_icon:steam:${HADES_APP_ID}`;
const ALICE = createUserID(900_000_000_000_000_001n);
const logger = new RecordingLogger();

async function expectedHash(): Promise<string> {
	return (await encodeGameIcon(await steamIconBytes())).hash;
}

describe('GameIconService.block', () => {
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
		vi.setSystemTime(START);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('block_sets_blocked_forgets_the_lru_and_queues_the_blob', async () => {
		const k = await createServiceKit({logger});
		const hash = await expectedHash();
		const cover = await expectedCoverHash();
		expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({source: 'steam', hash, cover});
		await k.service.whenIdle();
		const {row, previousHash, previousCoverHash} = await k.service.block(HADES_APP_ID);
		// What was blocked, for the audit log.
		expect(previousHash).toBe(hash);
		expect(previousCoverHash).toBe(cover);
		expect(row).toMatchObject({cover_hash: null});
		expect(row).toMatchObject({state: 'blocked', hash: null, next_check_at: null});
		expect(await k.repository.get('steam', HADES)).toEqual(row);
		expect(k.lru.get('steam', HADES)?.state).not.toBe('ok');
		expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
		expect(k.deletions.queued).toEqual([
			{
				s3Key: gameIconStorageKey(hash),
				cdnUrl: `${Config.endpoints.media}/game-icons/steam/${hash}.webp`,
				reason: 'game_icon_blocked',
			},
			{
				s3Key: gameIconStorageKey(cover),
				cdnUrl: `${Config.endpoints.media}/game-icons/steam/${cover}.webp`,
				reason: 'game_icon_blocked',
			},
		]);
		// Years later: no re-check, no request.
		vi.setSystemTime(START + 20 * GAME_ICON_OK_RECHECK_MS);
		const requests = k.steamRequests();
		expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toBeNull();
		expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({state: 'blocked'});
		expect(k.steamRequests()).toBe(requests);
	});

	it('block_of_unknown_id_creates_blocked_row', async () => {
		const k = await createServiceKit({logger});
		expect(await k.service.block(77)).toMatchObject({row: {state: 'blocked', app_id: 77n}, previousHash: null});
		// Blocking it again: nothing was served, so nothing was blocked.
		expect((await k.service.block(77)).previousHash).toBeNull();
		expect(await k.service.resolveForValidation(ALICE, 77)).toBeNull();
		expect(k.steamRequests()).toBe(0);
		expect(k.deletions.queued).toEqual([]);
	});

	it('block_wins_over_a_running_refresh', async () => {
		const k = await createServiceKit({logger});
		await k.repository.upsert(
			iconRow(HADES, {steam_icon: '1111111111111111111111111111111111111111', next_check_at: new Date(START - 1)}),
		);
		// The block lands right after the refresh's last re-read of the row, before its write.
		const get = k.repository.get.bind(k.repository);
		let reads = 0;
		let block: Promise<unknown> | null = null;
		vi.spyOn(k.repository, 'get').mockImplementation(async (source, appId) => {
			const row = await get(source, appId);
			reads++;
			if (reads === 2 && !block) block = k.service.block(HADES_APP_ID);
			return row;
		});
		const refresh = k.service.refresh(HADES_APP_ID);
		await vi.advanceTimersByTimeAsync(5_000);
		await refresh;
		expect(block).not.toBeNull();
		// The block was waiting for the refresh's lock; let its next poll run.
		await vi.advanceTimersByTimeAsync(1_000);
		await block;
		expect(await get('steam', HADES)).toMatchObject({state: 'blocked', hash: null});
		// The blob the refresh stored is queued: blocked rows serve nothing.
		expect(k.deletions.queued.map((item) => item.s3Key)).toContain(gameIconStorageKey(await expectedHash()));
	});

	it('fetch_write_refuses_to_overwrite_a_blocked_row', async () => {
		const k = await createServiceKit({logger});
		k.unfurler.answerWith(
			(request) => new Promise((resolve) => setTimeout(() => resolve(steamAnswersIconFor(request)), 1_000)),
		);
		const refresh = k.service.refresh(HADES_APP_ID);
		await vi.advanceTimersByTimeAsync(100);
		// An admin block made by a process that does not respect the lock (or before this one took it).
		await k.repository.upsert(iconRow(HADES, {state: 'blocked', hash: null, next_check_at: null}));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await refresh).toMatchObject({state: 'blocked'});
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'blocked'});
	});

	it('block_gives_up_with_busy_when_the_lock_never_frees', async () => {
		const k = await createServiceKit({logger});
		// A holder that renews forever (or a stuck KV key without expiry).
		await k.kv.set(LOCK, 'stuck');
		const block = k.service.block(HADES_APP_ID).catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await block).toBeInstanceOf(GameIconBusyError);
		expect(await k.repository.get('steam', HADES)).toBeNull();
	});

	it('unblock_lets_the_next_validation_fetch_again', async () => {
		const k = await createServiceKit({logger});
		await k.service.block(HADES_APP_ID);
		expect(await k.service.unblock(HADES_APP_ID)).toBe(true);
		expect(await k.repository.get('steam', HADES)).toBeNull();
		expect(await k.service.resolveForValidation(ALICE, HADES_APP_ID)).toEqual({
			source: 'steam',
			hash: await expectedHash(),
			cover: await expectedCoverHash(),
		});
		await k.service.whenIdle();
		expect(await k.service.lookupStored(HADES_APP_ID)).toMatchObject({cover: await expectedCoverHash()});
		// Unblocking a row that is not blocked changes nothing.
		expect(await k.service.unblock(HADES_APP_ID)).toBe(false);
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'ok'});
	});
});
