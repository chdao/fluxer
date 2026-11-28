// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one-off, operator-triggered backfill of name banner stills: every animated banner stored before banners kept
 * their first frame as a still (instance, community and personal alike) gets one, written with the upload's own
 * code path (`encodeNameplateStill` of the stored animation, `NameplateImageService.storeStill`). Until it runs,
 * and for any banner it could not do, the media proxy keeps cutting the still from the animation.
 *
 * - Idempotent: a banner whose still exists is skipped, so running it twice, or after uploads made stills, is
 *   harmless.
 * - One chain at a time: the run is a chain of `backfillNameplateStills` jobs carrying the run's id. Each job holds
 *   the KV lock `nameplate_stills_backfill:lock` while it works, does one page of at most `BACKFILL_PAGE_SIZE` rows
 *   with a pause after each banner, saves the cursor, and queues the next job. A trigger while a run is moving
 *   answers "already running"; a run whose progress has not moved for `BACKFILL_STALE_MS` (its job was lost to a
 *   restart) is taken over from its cursor by the next trigger, and the old chain stops at its next job.
 * - Bounded: one page per job, so the worker lane is never held for long; it runs in the worker, never in an
 *   upload's encode slots.
 * - Never resurrects: the row is read again right before the write. A community or instance banner must still be
 *   available with that picture, and is read once more after the write (a still written while a deletion ran is
 *   removed again). A personal banner is written under its owner's slot lock, the lock the settle cron deletes
 *   under, and only while its available by-id row and its active slot both name that picture and the picture is
 *   not waiting in the retired set.
 * - Logs only counts: no banner id, no user id.
 */

import {randomUUID} from 'node:crypto';
import {createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {withCosmeticsLock} from '@app/api/cosmetics/CosmeticsService';
import {
	encodeNameplateStill,
	type NameplateImageService,
	nameplateStillKey,
} from '@app/api/cosmetics/NameplateImageService';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {PERSONAL_RETIRED_KEY, personalStorageKey} from '@app/api/cosmetics/PersonalRetirement';
import type {NameplateByIdRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildMemberRoleWriteLocks} from '@app/api/guild/services/member/GuildMemberRoleWriteLock';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {Logger} from '@app/api/Logger';
import type {WorkerTaskName} from '@app/api/worker/WorkerLaneConfig';
import {PERSONAL_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {LoggerInterface} from '@fluxer/logger/src/LoggerInterface';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';
import type {IWorkerService} from '@pkgs/worker/src/contracts/IWorkerService';

export const BACKFILL_NAMEPLATE_STILLS_TASK = 'backfillNameplateStills' satisfies WorkerTaskName;
export const BACKFILL_PROGRESS_KEY = 'nameplate_stills_backfill:progress';
export const BACKFILL_LOCK_KEY = 'nameplate_stills_backfill:lock';
const BACKFILL_TRIGGER_KEY = 'nameplate_stills_backfill:trigger';
/** Rows one job reads and works through. */
export const BACKFILL_PAGE_SIZE = 25;
/** The pause after each banner a job worked on, so the backfill never takes the worker's CPU or storage for long. */
export const BACKFILL_PAUSE_MS = 200;
/** A running backfill whose progress has not moved for this long has lost its job; a trigger takes it over. */
export const BACKFILL_STALE_MS = 5 * 60 * 1000;
const LOCK_TTL_S = 60;
const PROGRESS_TTL_S = 90 * 24 * 60 * 60;

export interface NameplateStillsBackfillProgress {
	state: 'idle' | 'running' | 'done';
	/** Animated banners looked at so far: `done + skipped + failed`. */
	total: number;
	/** Stills written. */
	done: number;
	/** Banners with a still already, or no longer available (deleted, being deleted, replaced) when checked. */
	skipped: number;
	/** Banners whose still could not be written (the media proxy keeps extracting theirs). */
	failed: number;
	started_at: string | null;
	updated_at: string | null;
	finished_at: string | null;
}

interface StoredProgress extends NameplateStillsBackfillProgress {
	run_id: string;
	/** Where the next job resumes the walk of the by-id table; null for the first page. */
	page_state: string | null;
}

export interface NameplateStillsBackfillDeps {
	kv: Pick<IKVProvider, 'get' | 'set' | 'setnx' | 'del' | 'acquireLock' | 'releaseLock' | 'zrangebyscore'>;
	nameplates: Pick<NameplateRepository, 'getById' | 'scanByIdPage'>;
	slots: Pick<PersonalNameplateRepository, 'listSlots'>;
	/** The per-user slot lock `cosmetics:personal:{userId}` uploads and the settle cron work under. */
	locks: GuildMemberRoleWriteLocks;
	storage: Pick<IStorageService, 'getObjectMetadata' | 'readObject' | 'deleteObject'>;
	images: Pick<NameplateImageService, 'storeStill'>;
	worker: Pick<IWorkerService<WorkerTaskName>, 'addJob'>;
	clock?: () => number;
	sleep?: (ms: number) => Promise<void>;
	logger?: LoggerInterface;
}

type Outcome = 'done' | 'skipped' | 'failed' | 'static';

function publicProgress(stored: StoredProgress | null): NameplateStillsBackfillProgress {
	if (!stored) {
		return {
			state: 'idle',
			total: 0,
			done: 0,
			skipped: 0,
			failed: 0,
			started_at: null,
			updated_at: null,
			finished_at: null,
		};
	}
	const {run_id: _run, page_state: _page, ...visible} = stored;
	return visible;
}

function animationKey(nameplateId: bigint, hash: string): string {
	return personalStorageKey(nameplateId, hash);
}

export class NameplateStillsBackfill {
	private readonly clock: () => number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly logger: LoggerInterface;

	constructor(private readonly deps: NameplateStillsBackfillDeps) {
		this.clock = deps.clock ?? (() => Date.now());
		this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.logger = deps.logger ?? Logger;
	}

	async progress(): Promise<NameplateStillsBackfillProgress> {
		return publicProgress(await this.read());
	}

	/**
	 * Starts a run, or answers that one is already moving. A run that is done starts over (skipping every banner that
	 * has its still); a run that stopped moving is taken over from its cursor. Answers at once: the work is queued.
	 */
	async trigger(): Promise<{accepted: boolean; progress: NameplateStillsBackfillProgress}> {
		// Two triggers at the same moment: the second sees the first's run.
		if (!(await this.deps.kv.setnx(BACKFILL_TRIGGER_KEY, '1', 10))) {
			return {accepted: false, progress: await this.progress()};
		}
		try {
			const current = await this.read();
			const now = this.clock();
			if (current?.state === 'running' && !this.stale(current, now)) {
				return {accepted: false, progress: publicProgress(current)};
			}
			const at = new Date(now).toISOString();
			const next: StoredProgress =
				current?.state === 'running'
					? {...current, run_id: randomUUID(), updated_at: at}
					: {
							run_id: randomUUID(),
							state: 'running',
							page_state: null,
							total: 0,
							done: 0,
							skipped: 0,
							failed: 0,
							started_at: at,
							updated_at: at,
							finished_at: null,
						};
			await this.write(next);
			await this.deps.worker.addJob(BACKFILL_NAMEPLATE_STILLS_TASK, {run_id: next.run_id});
			this.logger.info(publicProgress(next), 'Name banner stills backfill started');
			return {accepted: true, progress: publicProgress(next)};
		} finally {
			await this.deps.kv.del(BACKFILL_TRIGGER_KEY);
		}
	}

	/** The worker task: one page of the run `runId`, then the next job. A job of an older run does nothing. */
	async runPage(runId: string): Promise<void> {
		const token = randomUUID();
		if (!(await this.deps.kv.acquireLock(BACKFILL_LOCK_KEY, token, LOCK_TTL_S))) return;
		try {
			let progress = await this.read();
			if (!progress || progress.state !== 'running' || progress.run_id !== runId) return;
			const page = await this.deps.nameplates.scanByIdPage(BACKFILL_PAGE_SIZE, progress.page_state);
			for (const row of page.rows) {
				const outcome = await this.backfillOne(row);
				if (outcome === 'static') continue;
				progress = {...progress, total: progress.total + 1, [outcome]: progress[outcome] + 1};
				progress.updated_at = new Date(this.clock()).toISOString();
				await this.write(progress);
				await this.sleep(BACKFILL_PAUSE_MS);
			}
			// A newer run may have taken over while this page ran: it owns the cursor from now on.
			const latest = await this.read();
			if (latest?.run_id !== runId) return;
			const at = new Date(this.clock()).toISOString();
			if (page.pageState === null) {
				progress = {...progress, state: 'done', page_state: null, updated_at: at, finished_at: at};
				await this.write(progress);
				this.logger.info(publicProgress(progress), 'Name banner stills backfill finished');
				return;
			}
			progress = {...progress, page_state: page.pageState, updated_at: at};
			await this.write(progress);
			await this.deps.worker.addJob(BACKFILL_NAMEPLATE_STILLS_TASK, {run_id: runId});
		} finally {
			await this.deps.kv.releaseLock(BACKFILL_LOCK_KEY, token).catch(() => false);
		}
	}

	private async backfillOne(row: NameplateByIdRow): Promise<Outcome> {
		if (!row.animated || !row.hash.startsWith('a_')) return 'static';
		try {
			if (!row.available) return 'skipped';
			if (await this.stillStored(row)) return 'skipped';
			if (row.guild_id === PERSONAL_SCOPE) {
				if (row.owner_id == null) return 'skipped';
				return await withCosmeticsLock(this.deps.locks, `cosmetics:personal:${createUserID(row.owner_id)}`, () =>
					this.backfillPersonal(row, row.owner_id!),
				);
			}
			return await this.backfillCommunity(row);
		} catch (error) {
			// No id at all: the backfill logs counts only.
			this.logger.warn({error}, 'A name banner still could not be backfilled');
			return 'failed';
		}
	}

	/** Under the owner's slot lock: only a picture that is current and not retired gets a still. */
	private async backfillPersonal(row: NameplateByIdRow, ownerId: bigint): Promise<Outcome> {
		const byId = await this.deps.nameplates.getById(row.nameplate_id);
		if (!byId?.available || byId.hash !== row.hash || byId.guild_id !== PERSONAL_SCOPE) return 'skipped';
		const slot = (await this.deps.slots.listSlots(createUserID(ownerId))).find(
			(candidate) => candidate.nameplate_id === row.nameplate_id,
		);
		if (slot?.state !== 'active' || slot.hash !== row.hash) return 'skipped';
		const retired = await this.deps.kv.zrangebyscore(PERSONAL_RETIRED_KEY, '-inf', '+inf');
		if (retired.includes(personalStorageKey(row.nameplate_id, row.hash))) return 'skipped';
		if (await this.stillStored(row)) return 'skipped';
		return this.writeStill(row);
	}

	/** A community or instance banner: available with this picture before the write, and still so after it. */
	private async backfillCommunity(row: NameplateByIdRow): Promise<Outcome> {
		const before = await this.deps.nameplates.getById(row.nameplate_id);
		if (!before?.available || before.hash !== row.hash) return 'skipped';
		const outcome = await this.writeStill(row);
		if (outcome !== 'done') return outcome;
		const after = await this.deps.nameplates.getById(row.nameplate_id);
		const animation = await this.deps.storage.getObjectMetadata(
			Config.s3.buckets.cdn,
			animationKey(row.nameplate_id, row.hash),
		);
		if (!after?.available || after.hash !== row.hash || animation === null) {
			// A deletion ran meanwhile: take the still away again, as the deletion would have.
			await this.deps.storage.deleteObject(Config.s3.buckets.cdn, nameplateStillKey(row.nameplate_id, row.hash));
			return 'skipped';
		}
		return 'done';
	}

	/** The upload's own path: the stored animation, its first frame, stored beside it. */
	private async writeStill(row: NameplateByIdRow): Promise<Outcome> {
		let animation: Uint8Array;
		try {
			animation = await this.deps.storage.readObject(Config.s3.buckets.cdn, animationKey(row.nameplate_id, row.hash));
		} catch {
			// The animation is not stored (any more): nothing to make a still from.
			return 'skipped';
		}
		const still = await encodeNameplateStill(Buffer.from(animation));
		await this.deps.images.storeStill(row.nameplate_id, row.hash, still);
		return 'done';
	}

	private async stillStored(row: NameplateByIdRow): Promise<boolean> {
		const meta = await this.deps.storage.getObjectMetadata(
			Config.s3.buckets.cdn,
			nameplateStillKey(row.nameplate_id, row.hash),
		);
		return meta !== null;
	}

	private stale(progress: StoredProgress, now: number): boolean {
		const updated = progress.updated_at ? Date.parse(progress.updated_at) : 0;
		return now - updated >= BACKFILL_STALE_MS;
	}

	private async read(): Promise<StoredProgress | null> {
		const raw = await this.deps.kv.get(BACKFILL_PROGRESS_KEY);
		if (!raw) return null;
		try {
			return JSON.parse(raw) as StoredProgress;
		} catch {
			return null;
		}
	}

	private async write(progress: StoredProgress): Promise<void> {
		await this.deps.kv.set(BACKFILL_PROGRESS_KEY, JSON.stringify(progress), 'EX', PROGRESS_TTL_S);
	}
}
