// SPDX-License-Identifier: AGPL-3.0-or-later

import {Config} from '@app/api/Config';
import {gameIconBlobReferenced} from '@app/api/game_icons/GameIconBlobs';
import {
	GAME_ICON_UNUSED_ROW_KEEP_MS,
	SWEEP_REFRESH_CAP,
	SWEEP_REFRESH_SPACING_MS,
} from '@app/api/game_icons/GameIconService';
import {createServiceKit, iconRow, RecordingLogger} from '@app/api/game_icons/tests/GameIconServiceKit';
import {
	GAME_ICON_RETIRED_KEEP_MS,
	GAME_ICON_STEAM_REQUESTS_PER_DAY,
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE,
} from '@fluxer/constants/src/GameIconConstants';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 10, 28);
const OLD = 'aaaaaaaaaaaaaaaa';
const NEW = 'bbbbbbbbbbbbbbbb';

const logger = new RecordingLogger();

describe('GameIconService.sweep', () => {
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date']});
		vi.setSystemTime(START);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('sweep_deletes_retired_blobs_older_than_7_days_only', async () => {
		const k = await createServiceKit({logger});
		const fresh = new Date(START + 30 * DAY_MS);
		await k.repository.upsert(
			iconRow(1n, {hash: NEW, retired_hash: OLD, retired_at: new Date(START - 8 * DAY_MS), next_check_at: fresh}),
		);
		await k.repository.upsert(
			iconRow(2n, {
				hash: 'cccccccccccccccc',
				retired_hash: 'dddddddddddddddd',
				retired_at: new Date(START - 6 * DAY_MS),
				next_check_at: fresh,
			}),
		);
		expect(await k.service.sweep()).toEqual({retiredDeleted: 1, refreshesQueued: 0, unusedDeleted: 0});
		expect(k.deletions.queued).toEqual([
			{
				s3Key: `game-icons/steam/${OLD}`,
				cdnUrl: `${Config.endpoints.media}/game-icons/steam/${OLD}.webp`,
				reason: 'game_icon_retired',
			},
		]);
		expect(await k.repository.get('steam', 1n)).toMatchObject({hash: NEW, retired_hash: null, retired_at: null});
		expect(await k.repository.get('steam', 2n)).toMatchObject({retired_hash: 'dddddddddddddddd'});
		expect(k.steamRequests()).toBe(0);

		// Exactly 7 days after retirement it goes too.
		vi.setSystemTime(START + DAY_MS);
		expect((await k.service.sweep()).retiredDeleted).toBe(1);
		expect(k.deletions.queued.map((item) => item.s3Key)).toEqual([
			`game-icons/steam/${OLD}`,
			'game-icons/steam/dddddddddddddddd',
		]);
	});

	it('sweep_queues_refresh_for_stale_ok_rows_only', async () => {
		// `none` and `failed` rows are re-checked only when a validation sees them due, so their `checked_at`
		// says when someone last played them; that is what lets the sweep drop the unused ones.
		const k = await createServiceKit({logger});
		const past = new Date(START - 1);
		const future = new Date(START + DAY_MS);
		await k.repository.upsert(iconRow(1n, {next_check_at: past}));
		await k.repository.upsert(iconRow(2n, {state: 'none', hash: null, next_check_at: past}));
		await k.repository.upsert(iconRow(3n, {next_check_at: future}));
		await k.repository.upsert(iconRow(4n, {state: 'blocked', next_check_at: past}));
		await k.repository.upsert(iconRow(5n, {state: 'failed', hash: null, failures: 1, next_check_at: past}));
		expect(await k.service.sweep()).toEqual({retiredDeleted: 0, refreshesQueued: 1, unusedDeleted: 0});
		expect(k.worker.byTask('refreshGameIcon').map((job) => job.payload)).toEqual([{source: 'steam', app_id: '1'}]);
		expect(k.steamRequests()).toBe(0);
	});

	it('sweep_caps_and_spreads_refresh_jobs', async () => {
		const k = await createServiceKit({logger});
		const rows = SWEEP_REFRESH_CAP + 100;
		for (let app = 1; app <= rows; app++) {
			// The most overdue first: app 1 is the oldest.
			await k.repository.upsert(iconRow(BigInt(app), {next_check_at: new Date(START - (rows - app + 1) * 1000)}));
		}
		expect((await k.service.sweep()).refreshesQueued).toBe(SWEEP_REFRESH_CAP);
		const jobs = k.worker.byTask('refreshGameIcon');
		expect(jobs).toHaveLength(SWEEP_REFRESH_CAP);
		expect(jobs[0]!.payload).toEqual({source: 'steam', app_id: '1'});
		const runAts = jobs.map((job) => job.options?.runAt?.getTime() ?? START);
		for (let i = 1; i < runAts.length; i++) expect(runAts[i]! - runAts[i - 1]!).toBe(SWEEP_REFRESH_SPACING_MS);
		// Spread this way, even refreshes that each change their icon (three requests) use half the minute.
		expect((3 * 60_000) / SWEEP_REFRESH_SPACING_MS).toBeLessThanOrEqual(GAME_ICON_STEAM_REQUESTS_PER_MINUTE / 2);
		expect(SWEEP_REFRESH_CAP * 3).toBeLessThanOrEqual(GAME_ICON_STEAM_REQUESTS_PER_DAY / 2);
	});

	it('sweep_reads_the_partition_once', async () => {
		const k = await createServiceKit({logger});
		for (let app = 1; app <= 5; app++) {
			await k.repository.upsert(
				iconRow(BigInt(app), {
					hash: `${app}`.repeat(16),
					retired_hash: `${app + 5}`.repeat(16).slice(0, 16),
					retired_at: new Date(START - 8 * DAY_MS),
					next_check_at: new Date(START + DAY_MS),
				}),
			);
		}
		const list = vi.spyOn(k.repository, 'list');
		expect((await k.service.sweep()).retiredDeleted).toBe(5);
		expect(list).toHaveBeenCalledTimes(1);
	});

	it('sweep_deletes_none_and_failed_rows_unvalidated_for_90_days', async () => {
		const k = await createServiceKit({logger});
		const old = new Date(START - GAME_ICON_UNUSED_ROW_KEEP_MS - 1);
		const recent = new Date(START - GAME_ICON_UNUSED_ROW_KEEP_MS + DAY_MS);
		await k.repository.upsert(iconRow(1n, {state: 'none', hash: null, checked_at: old, next_check_at: old}));
		await k.repository.upsert(iconRow(2n, {state: 'failed', hash: null, failures: 9, checked_at: old}));
		await k.repository.upsert(iconRow(3n, {state: 'none', hash: null, checked_at: recent}));
		await k.repository.upsert(iconRow(4n, {checked_at: old, next_check_at: new Date(START + DAY_MS)}));
		await k.repository.upsert(iconRow(5n, {state: 'blocked', checked_at: old, next_check_at: null}));
		expect((await k.service.sweep()).unusedDeleted).toBe(2);
		expect(await k.repository.get('steam', 1n)).toBeNull();
		expect(await k.repository.get('steam', 2n)).toBeNull();
		expect(await k.repository.get('steam', 3n)).not.toBeNull();
		expect(await k.repository.get('steam', 4n)).not.toBeNull();
		expect(await k.repository.get('steam', 5n)).toMatchObject({state: 'blocked'});
	});

	it('sweep_decides_due_from_the_row_reread_under_the_lock', async () => {
		const k = await createServiceKit({logger});
		const listed = iconRow(1n, {
			hash: NEW,
			retired_hash: OLD,
			retired_at: new Date(START - 8 * DAY_MS),
			next_check_at: new Date(START + DAY_MS),
		});
		// By the time the sweep holds the lock, a refresh has retired OLD again, just now.
		await k.repository.upsert({...listed, retired_at: new Date(START)});
		vi.spyOn(k.repository, 'list').mockResolvedValueOnce([listed]);
		expect((await k.service.sweep()).retiredDeleted).toBe(0);
		expect(k.deletions.queued).toEqual([]);
		expect(await k.repository.get('steam', 1n)).toMatchObject({retired_hash: OLD});
	});

	it('sweep_queues_nothing_when_fetching_is_not_allowed', async () => {
		const k = await createServiceKit({logger, fetchingAllowed: () => false});
		await k.repository.upsert(iconRow(1n, {next_check_at: new Date(START - 1)}));
		expect(await k.service.sweep()).toEqual({retiredDeleted: 0, refreshesQueued: 0, unusedDeleted: 0});
		expect(k.worker.jobs).toHaveLength(0);
	});

	it('shared_blob_is_kept_while_another_row_uses_it', async () => {
		// A demo and its game have the same icon, so one content-hashed blob serves both.
		const k = await createServiceKit({logger});
		const future = new Date(START + 60 * DAY_MS);
		await k.repository.upsert(iconRow(1n, {hash: OLD, next_check_at: future}));
		await k.repository.upsert(iconRow(2n, {hash: OLD, next_check_at: future}));

		// The demo's icon changes; the game still serves the old blob.
		await k.repository.upsert(
			iconRow(1n, {hash: NEW, retired_hash: OLD, retired_at: new Date(START), next_check_at: future}),
		);
		vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS);
		expect((await k.service.sweep()).retiredDeleted).toBe(0);
		expect(k.deletions.queued).toHaveLength(0);
		expect(await k.repository.get('steam', 1n)).toMatchObject({retired_hash: null});

		// The game changes as well, and once its 7 days pass the blob goes.
		const changed = START + GAME_ICON_RETIRED_KEEP_MS;
		await k.repository.upsert(
			iconRow(2n, {hash: NEW, retired_hash: OLD, retired_at: new Date(changed), next_check_at: future}),
		);
		vi.setSystemTime(changed + DAY_MS);
		expect((await k.service.sweep()).retiredDeleted).toBe(0);
		vi.setSystemTime(changed + GAME_ICON_RETIRED_KEEP_MS);
		expect((await k.service.sweep()).retiredDeleted).toBe(1);
		expect(k.deletions.queued.map((item) => item.s3Key)).toEqual([`game-icons/steam/${OLD}`]);
		// NEW is served by both rows and is never deleted.
		expect(gameIconBlobReferenced(NEW, await k.repository.list('steam'), Date.now())).toBe(true);
	});

	it('retired_blob_not_yet_due_on_another_row_is_kept', async () => {
		const k = await createServiceKit({logger});
		const future = new Date(START + 60 * DAY_MS);
		await k.repository.upsert(
			iconRow(1n, {hash: NEW, retired_hash: OLD, retired_at: new Date(START - 8 * DAY_MS), next_check_at: future}),
		);
		await k.repository.upsert(
			iconRow(2n, {hash: NEW, retired_hash: OLD, retired_at: new Date(START - DAY_MS), next_check_at: future}),
		);
		expect((await k.service.sweep()).retiredDeleted).toBe(0);
		vi.setSystemTime(START + 6 * DAY_MS);
		expect((await k.service.sweep()).retiredDeleted).toBe(1);
		expect(k.deletions.queued.map((item) => item.s3Key)).toEqual([`game-icons/steam/${OLD}`]);
	});
});
