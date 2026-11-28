// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The operator-triggered name banner stills backfill, over fakes for the tables and the real KV mock, storage mock
 * and image service: all three scopes, skipping, a banner deleted mid-run, re-triggering, a lost job taken over.
 */

import {Config} from '@app/api/Config';
import {encodeNameplateStill, NameplateImageService, nameplateStillKey} from '@app/api/cosmetics/NameplateImageService';
import {
	BACKFILL_NAMEPLATE_STILLS_TASK,
	BACKFILL_PAGE_SIZE,
	BACKFILL_PROGRESS_KEY,
	BACKFILL_STALE_MS,
	NameplateStillsBackfill,
	NameplateStillsBackfillBusyError,
} from '@app/api/cosmetics/NameplateStillsBackfill';
import {PERSONAL_RETIRED_KEY} from '@app/api/cosmetics/PersonalRetirement';
import type {NameplateByIdRow, UserNameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {IMediaService} from '@app/api/infrastructure/IMediaService';
import {MockStorageService} from '@app/api/test/mocks/MockStorageService';
import {RecordingWorkerService} from '@app/api/test/RecordingWorkerService';
import {
	INSTANCE_SCOPE,
	NAMEPLATE_HEIGHT,
	NAMEPLATE_WIDTH,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
import type {LoggerInterface} from '@fluxer/logger/src/LoggerInterface';
import {MockKVProvider} from '@pkgs/kv_client/src/testing/MockKVProvider';
import sharp from 'sharp';
import {beforeAll, describe, expect, test} from 'vitest';

const GUILD = 1420000000000000900n;
const OWNER = 900000000000000777n;

let animation: Buffer;
let stillOfAnimation: Buffer;

async function animatedBanner(): Promise<Buffer> {
	const frame = (value: number) => Buffer.alloc(NAMEPLATE_WIDTH * NAMEPLATE_HEIGHT * 3, value);
	return sharp(Buffer.concat([frame(40), frame(200)]), {
		raw: {width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT * 2, channels: 3, pageHeight: NAMEPLATE_HEIGHT},
	})
		.webp({quality: 95, delay: [100, 100], loop: 0})
		.toBuffer();
}

class RecordingLogger implements LoggerInterface {
	readonly entries: Array<string> = [];
	private record(fields: object | string, message?: string): void {
		this.entries.push(JSON.stringify({fields, message}, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)));
	}
	trace = (f: object | string, m?: string) => this.record(f, m);
	debug = (f: object | string, m?: string) => this.record(f, m);
	info = (f: object | string, m?: string) => this.record(f, m);
	warn = (f: object | string, m?: string) => this.record(f, m);
	error = (f: object | string, m?: string) => this.record(f, m);
	fatal = (f: object | string, m?: string) => this.record(f, m);
	child(): this {
		return this;
	}
}

/** The by-id table and the personal slots, in memory; the scan pages by position. */
class FakeTables {
	readonly byId = new Map<bigint, NameplateByIdRow>();
	readonly slots = new Map<bigint, Array<UserNameplateRow>>();
	/** Called with each id `getById` is asked for, before it answers (to delete a banner mid-run). */
	onGet: ((id: bigint) => void) | null = null;

	async getById(id: bigint): Promise<NameplateByIdRow | null> {
		this.onGet?.(id);
		return this.byId.get(id) ?? null;
	}

	async scanByIdPage(pageSize: number, pageState: string | null) {
		const ids = [...this.byId.keys()].sort((a, b) => (a < b ? -1 : 1));
		const start = pageState === null ? 0 : Number(pageState);
		const rows = ids.slice(start, start + pageSize).map((id) => this.byId.get(id)!);
		const next = start + pageSize;
		return {rows, pageState: next < ids.length ? String(next) : null};
	}

	async listSlots(userId: bigint): Promise<Array<UserNameplateRow>> {
		return this.slots.get(BigInt(userId)) ?? [];
	}
}

interface Kit {
	backfill: NameplateStillsBackfill;
	tables: FakeTables;
	storage: MockStorageService;
	kv: MockKVProvider;
	worker: RecordingWorkerService;
	logger: RecordingLogger;
	locks: {
		acquireLock: (key: string, ttl: number) => Promise<string | null>;
		releaseLock: (key: string, token: string) => Promise<boolean>;
	};
	now: {value: number};
	/** Runs queued backfill jobs until none is left. */
	drain(): Promise<void>;
}

function createKit(): Kit {
	const tables = new FakeTables();
	const storage = new MockStorageService();
	const kv = new MockKVProvider();
	const worker = new RecordingWorkerService();
	const logger = new RecordingLogger();
	const now = {value: Date.UTC(2026, 10, 28, 12)};
	const locks = {
		acquireLock: async (key: string, ttl: number) => ((await kv.acquireLock(key, `t:${key}`, ttl)) ? `t:${key}` : null),
		releaseLock: async (key: string, token: string) => kv.releaseLock(key, token),
	};
	const backfill = new NameplateStillsBackfill({
		kv,
		nameplates: tables,
		slots: tables as never,
		locks: {
			acquireLock: (key: string, ttl: number) => locks.acquireLock(key, ttl),
			releaseLock: (key: string, token: string) => locks.releaseLock(key, token),
		} as never,
		storage,
		images: new NameplateImageService(storage, {} as IMediaService),
		worker,
		clock: () => now.value,
		sleep: async () => {},
		logger,
	});
	const drain = async () => {
		for (let guard = 0; guard < 1000; guard++) {
			const job = worker.jobs.shift();
			if (!job) return;
			expect(job.taskType).toBe(BACKFILL_NAMEPLATE_STILLS_TASK);
			await backfill.runPage(String(job.payload.run_id));
		}
		throw new Error('the backfill never finished');
	};
	return {backfill, tables, storage, kv, worker, logger, locks, now, drain};
}

function animationKey(id: bigint, hash: string): string {
	return `nameplates/${id}/${hash.replace(/^a_/, '')}`;
}

async function storeAnimated(kit: Kit, row: Omit<NameplateByIdRow, 'animated' | 'available'> & {available?: boolean}) {
	const full: NameplateByIdRow = {animated: true, available: true, ...row};
	kit.tables.byId.set(full.nameplate_id, full);
	await kit.storage.uploadObject({
		bucket: Config.s3.buckets.cdn,
		key: animationKey(full.nameplate_id, full.hash),
		body: animation,
	});
	return full;
}

function personalSlot(id: bigint, hash: string, state: UserNameplateRow['state'] = 'active'): UserNameplateRow {
	return {
		user_id: OWNER,
		nameplate_id: id,
		slot: 0,
		state,
		hash,
		animated: true,
		updated_at: new Date(),
		version: 1,
	} as UserNameplateRow;
}

function hasStill(kit: Kit, id: bigint, hash: string): boolean {
	return kit.storage.hasObject(Config.s3.buckets.cdn, nameplateStillKey(id, hash));
}

describe('NameplateStillsBackfill', () => {
	beforeAll(async () => {
		animation = await animatedBanner();
		stillOfAnimation = await encodeNameplateStill(animation);
	});

	test('backfills_every_scope_with_the_upload_path_and_skips_what_needs_nothing', async () => {
		const kit = createKit();
		const instance = await storeAnimated(kit, {nameplate_id: 11n, guild_id: INSTANCE_SCOPE, hash: 'a_00000011'});
		const community = await storeAnimated(kit, {nameplate_id: 12n, guild_id: GUILD, hash: 'a_00000012'});
		const personal = await storeAnimated(kit, {
			nameplate_id: 13n,
			guild_id: PERSONAL_SCOPE,
			owner_id: OWNER,
			slot: 0,
			hash: 'a_00000013',
		});
		kit.tables.slots.set(OWNER, [personalSlot(13n, 'a_00000013')]);
		// Already has its still (uploaded after the change): skipped, not rewritten.
		const recent = await storeAnimated(kit, {nameplate_id: 14n, guild_id: GUILD, hash: 'a_00000014'});
		await kit.storage.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: nameplateStillKey(14n, recent.hash),
			body: Buffer.from('kept'),
		});
		// A still banner: not counted at all.
		kit.tables.byId.set(15n, {nameplate_id: 15n, guild_id: GUILD, hash: '00000015', animated: false, available: true});
		// Unavailable (being deleted): skipped.
		await storeAnimated(kit, {nameplate_id: 16n, guild_id: GUILD, hash: 'a_00000016', available: false});

		expect((await kit.backfill.progress()).state).toBe('idle');
		const answer = await kit.backfill.trigger();
		expect(answer).toMatchObject({accepted: true, progress: {state: 'running', total: 0}});
		kit.storage.uploadObjectSpy.mockClear();
		await kit.drain();

		for (const row of [instance, community, personal]) {
			expect(hasStill(kit, row.nameplate_id, row.hash)).toBe(true);
			const stored = await kit.storage.readObject(Config.s3.buckets.cdn, nameplateStillKey(row.nameplate_id, row.hash));
			// Exactly what an upload stores for this animation.
			expect(Buffer.from(stored).equals(stillOfAnimation)).toBe(true);
		}
		expect(
			Buffer.from(await kit.storage.readObject(Config.s3.buckets.cdn, nameplateStillKey(14n, recent.hash))).toString(),
		).toBe('kept');
		expect(hasStill(kit, 15n, '00000015')).toBe(false);
		expect(hasStill(kit, 16n, 'a_00000016')).toBe(false);
		expect(kit.storage.uploadObjectSpy).toHaveBeenCalledTimes(3);
		expect(await kit.backfill.progress()).toMatchObject({state: 'done', total: 5, done: 3, skipped: 2, failed: 0});

		// Logs carry counts only: no banner id, no user id.
		for (const entry of kit.logger.entries) {
			for (const id of ['11', '12', '13', '14', '16', String(OWNER)]) expect(entry).not.toContain(`"${id}"`);
			expect(entry).not.toContain('000000');
		}
	});

	test('a_retrigger_is_harmless_and_a_second_trigger_while_running_is_refused', async () => {
		const kit = createKit();
		await storeAnimated(kit, {nameplate_id: 21n, guild_id: GUILD, hash: 'a_00000021'});
		expect((await kit.backfill.trigger()).accepted).toBe(true);
		// Running and moving: a second trigger is refused and queues nothing.
		expect(await kit.backfill.trigger()).toMatchObject({accepted: false, progress: {state: 'running'}});
		expect(kit.worker.jobs).toHaveLength(1);
		await kit.drain();
		expect(await kit.backfill.progress()).toMatchObject({state: 'done', done: 1});

		// Done: a new trigger walks again and skips everything.
		kit.storage.uploadObjectSpy.mockClear();
		expect((await kit.backfill.trigger()).accepted).toBe(true);
		await kit.drain();
		expect(kit.storage.uploadObjectSpy).not.toHaveBeenCalled();
		expect(await kit.backfill.progress()).toMatchObject({state: 'done', total: 1, done: 0, skipped: 1});
	});

	test('a_banner_deleted_mid_run_never_gets_a_still', async () => {
		const kit = createKit();
		const community = await storeAnimated(kit, {nameplate_id: 31n, guild_id: GUILD, hash: 'a_00000031'});
		// Deleted between the page read and the write: the re-read sees it unavailable.
		kit.tables.onGet = (id) => {
			if (id === community.nameplate_id) kit.tables.byId.set(id, {...community, available: false});
		};
		await kit.backfill.trigger();
		await kit.drain();
		expect(hasStill(kit, 31n, community.hash)).toBe(false);
		expect(await kit.backfill.progress()).toMatchObject({done: 0, skipped: 1});
	});

	test('a_community_banner_deleted_while_its_still_was_written_loses_the_still_again', async () => {
		const kit = createKit();
		const community = await storeAnimated(kit, {nameplate_id: 32n, guild_id: GUILD, hash: 'a_00000032'});
		let reads = 0;
		kit.tables.onGet = (id) => {
			// The second read is the one after the write: by then the deletion has run.
			if (id === community.nameplate_id && ++reads === 2) kit.tables.byId.delete(id);
		};
		await kit.backfill.trigger();
		await kit.drain();
		expect(hasStill(kit, 32n, community.hash)).toBe(false);
		expect(await kit.backfill.progress()).toMatchObject({done: 0, skipped: 1});
	});

	test('a_personal_picture_being_removed_or_retired_never_gets_a_still', async () => {
		const kit = createKit();
		const deleting = await storeAnimated(kit, {
			nameplate_id: 41n,
			guild_id: PERSONAL_SCOPE,
			owner_id: OWNER,
			slot: 0,
			hash: 'a_00000041',
		});
		const retired = await storeAnimated(kit, {
			nameplate_id: 42n,
			guild_id: PERSONAL_SCOPE,
			owner_id: OWNER,
			slot: 1,
			hash: 'a_00000042',
		});
		const replaced = await storeAnimated(kit, {
			nameplate_id: 43n,
			guild_id: PERSONAL_SCOPE,
			owner_id: OWNER,
			slot: 2,
			hash: 'a_00000043',
		});
		kit.tables.slots.set(OWNER, [
			personalSlot(41n, deleting.hash, 'deleting'),
			personalSlot(42n, retired.hash),
			// The slot names a newer picture than the by-id row read by the scan.
			personalSlot(43n, 'a_99999999'),
		]);
		await kit.kv.zadd(PERSONAL_RETIRED_KEY, kit.now.value + 60_000, animationKey(42n, retired.hash));
		await kit.backfill.trigger();
		await kit.drain();
		for (const row of [deleting, retired, replaced]) expect(hasStill(kit, row.nameplate_id, row.hash)).toBe(false);
		expect(await kit.backfill.progress()).toMatchObject({total: 3, done: 0, skipped: 3});
	});

	test('pages_are_bounded_and_a_lost_job_is_taken_over_from_its_cursor', async () => {
		const kit = createKit();
		const count = BACKFILL_PAGE_SIZE + 5;
		for (let i = 0; i < count; i++) {
			await storeAnimated(kit, {
				nameplate_id: 1000n + BigInt(i),
				guild_id: GUILD,
				hash: `a_${String(i).padStart(8, '0')}`,
			});
		}
		await kit.backfill.trigger();
		// One page, then the job for the next page is lost (a worker restart).
		const first = kit.worker.jobs.shift()!;
		await kit.backfill.runPage(String(first.payload.run_id));
		expect(await kit.backfill.progress()).toMatchObject({state: 'running', done: BACKFILL_PAGE_SIZE});
		kit.worker.jobs.length = 0;
		// Not yet stale: refused.
		expect((await kit.backfill.trigger()).accepted).toBe(false);
		kit.now.value += BACKFILL_STALE_MS;
		expect((await kit.backfill.trigger()).accepted).toBe(true);
		// The old chain's job, should it come back, does nothing.
		await kit.backfill.runPage(String(first.payload.run_id));
		await kit.drain();
		expect(await kit.backfill.progress()).toMatchObject({state: 'done', total: count, done: count, skipped: 0});
	});

	test('a_page_that_finds_the_lock_held_is_retried_and_never_dropped', async () => {
		const kit = createKit();
		await storeAnimated(kit, {nameplate_id: 51n, guild_id: GUILD, hash: 'a_00000051'});
		await kit.backfill.trigger();
		const job = kit.worker.jobs.shift()!;
		const runId = String(job.payload.run_id);
		await kit.kv.acquireLock('nameplate_stills_backfill:lock', 'someone-else', 60);
		// The worker delivers it again later: the job is not dropped.
		await expect(kit.backfill.runPage(runId)).rejects.toBeInstanceOf(NameplateStillsBackfillBusyError);
		expect(hasStill(kit, 51n, 'a_00000051')).toBe(false);
		expect(await kit.backfill.progress()).toMatchObject({state: 'running', total: 0});
		// While a page holds the lock, a trigger answers that a run is moving.
		expect((await kit.backfill.trigger()).accepted).toBe(false);
		await kit.kv.releaseLock('nameplate_stills_backfill:lock', 'someone-else');
		await kit.backfill.runPage(runId);
		await kit.drain();
		expect(await kit.backfill.progress()).toMatchObject({state: 'done', done: 1});
	});

	test('a_last_delivery_that_cannot_run_ends_the_run_failed', async () => {
		const kit = createKit();
		await storeAnimated(kit, {nameplate_id: 52n, guild_id: GUILD, hash: 'a_00000052'});
		await kit.backfill.trigger();
		const runId = String(kit.worker.jobs.shift()!.payload.run_id);
		await kit.kv.acquireLock('nameplate_stills_backfill:lock', 'someone-else', 60);
		await kit.backfill.runPage(runId, {isLastAttempt: true});
		expect(await kit.backfill.progress()).toMatchObject({state: 'failed', finished_at: expect.any(String)});
		await kit.kv.releaseLock('nameplate_stills_backfill:lock', 'someone-else');

		// A page that throws on its last delivery ends it failed too.
		const other = createKit();
		await storeAnimated(other, {nameplate_id: 53n, guild_id: GUILD, hash: 'a_00000053'});
		await other.backfill.trigger();
		const otherRun = String(other.worker.jobs.shift()!.payload.run_id);
		other.tables.scanByIdPage = async () => {
			throw new Error('db down');
		};
		await expect(other.backfill.runPage(otherRun, {isLastAttempt: true})).rejects.toThrow('db down');
		expect(await other.backfill.progress()).toMatchObject({state: 'failed'});
		// A failed run starts again on the next trigger.
		expect((await other.backfill.trigger()).accepted).toBe(true);

		// And a trigger whose job cannot be queued leaves no run `running`.
		const third = createKit();
		third.worker.failure = () => new Error('queue full');
		await expect(third.backfill.trigger()).rejects.toThrow('queue full');
		expect(await third.backfill.progress()).toMatchObject({state: 'failed'});
	});

	test('a_superseded_chain_never_overwrites_the_new_chains_progress', async () => {
		const kit = createKit();
		for (let i = 0; i < BACKFILL_PAGE_SIZE * 2; i++) {
			await storeAnimated(kit, {
				nameplate_id: 2000n + BigInt(i),
				guild_id: GUILD,
				hash: `a_${String(i).padStart(8, '1')}`,
			});
		}
		await kit.backfill.trigger();
		const oldRun = String(kit.worker.jobs.shift()!.payload.run_id);
		// The old chain's page is lost; the run is taken over once stale.
		kit.now.value += BACKFILL_STALE_MS;
		await kit.backfill.trigger();
		const newRun = String(kit.worker.jobs.shift()!.payload.run_id);
		expect(newRun).not.toBe(oldRun);
		// The old chain's job comes back after all, then the new one runs: the old one writes nothing.
		await kit.backfill.runPage(oldRun);
		expect(await kit.backfill.progress()).toMatchObject({state: 'running', total: 0});
		expect(kit.worker.jobs).toHaveLength(0);
		await kit.backfill.runPage(newRun);
		await kit.drain();
		expect(await kit.backfill.progress()).toMatchObject({
			state: 'done',
			total: BACKFILL_PAGE_SIZE * 2,
			done: BACKFILL_PAGE_SIZE * 2,
		});
		const stored = JSON.parse((await kit.kv.get(BACKFILL_PROGRESS_KEY))!) as {run_id: string};
		expect(stored.run_id).toBe(newRun);
	});

	test('a_superseded_chain_mid_page_stops_at_its_next_write', async () => {
		const kit = createKit();
		for (let i = 0; i < 3; i++) {
			await storeAnimated(kit, {
				nameplate_id: 3000n + BigInt(i),
				guild_id: GUILD,
				hash: `a_${String(i).padStart(8, '2')}`,
			});
		}
		await kit.backfill.trigger();
		const oldRun = String(kit.worker.jobs.shift()!.payload.run_id);
		let taken = false;
		// While the old page works on its first banner, the run is taken over (the new run's id is written).
		kit.tables.onGet = () => {
			if (taken) return;
			taken = true;
			void (async () => {
				const progress = JSON.parse((await kit.kv.get(BACKFILL_PROGRESS_KEY))!) as Record<string, unknown>;
				await kit.kv.set(BACKFILL_PROGRESS_KEY, JSON.stringify({...progress, run_id: 'the-new-run', total: 99}));
			})();
		};
		await kit.backfill.runPage(oldRun);
		const progress = JSON.parse((await kit.kv.get(BACKFILL_PROGRESS_KEY))!) as {run_id: string; total: number};
		expect(progress).toMatchObject({run_id: 'the-new-run', total: 99});
		expect(kit.worker.jobs).toHaveLength(0);
	});

	test('a_personal_still_is_read_and_encoded_before_the_slot_lock_is_taken', async () => {
		const kit = createKit();
		await storeAnimated(kit, {
			nameplate_id: 61n,
			guild_id: PERSONAL_SCOPE,
			owner_id: OWNER,
			slot: 0,
			hash: 'a_00000061',
		});
		kit.tables.slots.set(OWNER, [personalSlot(61n, 'a_00000061')]);
		const order: Array<string> = [];
		const read = kit.storage.readObject.bind(kit.storage);
		kit.storage.readObject = async (...args: Parameters<typeof read>) => {
			order.push('read');
			return read(...args);
		};
		const acquire = kit.locks.acquireLock;
		kit.locks.acquireLock = async (key: string, ttl: number) => {
			if (key.startsWith('cosmetics:personal:')) order.push('lock');
			return acquire(key, ttl);
		};
		const zscore = kit.kv.zscore.bind(kit.kv);
		const zrange = kit.kv.zrangebyscore.bind(kit.kv);
		let ranged = 0;
		kit.kv.zrangebyscore = (async (...args: Parameters<typeof zrange>) => {
			ranged++;
			return zrange(...args);
		}) as typeof kit.kv.zrangebyscore;
		kit.kv.zscore = async (key: string, member: string) => {
			order.push('zscore');
			return zscore(key, member);
		};
		await kit.backfill.trigger();
		await kit.drain();
		expect(hasStill(kit, 61n, 'a_00000061')).toBe(true);
		expect(order).toEqual(['read', 'lock', 'zscore']);
		// One member checked, never the whole retired set.
		expect(ranged).toBe(0);
	});
});
