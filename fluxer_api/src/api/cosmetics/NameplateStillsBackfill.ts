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
 *   restart) is taken over from its cursor by the next trigger. Every progress write checks the run id first, so a
 *   superseded chain stops without overwriting the new one's progress. A page that finds the lock held throws and is
 *   delivered again later; on its last delivery the run ends `failed`, so no run stays `running` with no job alive.
 * - Bounded: one page per job, so the worker lane is never held for long; it runs in the worker, never in an
 *   upload's encode slots.
 * - Never resurrects: the row is read again right before the write. A community or instance banner must still be
 *   available with that picture, and is read once more after the write (a still written while a deletion ran is
 *   removed again). A personal banner's still is read and encoded first, then written under its owner's slot lock,
 *   the lock the settle cron deletes under, and only while its available by-id row and its active slot both name that picture and the picture is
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
/** Rows one job reads and works through. */
export const BACKFILL_PAGE_SIZE = 25;
/** The pause after each banner a job worked on, so the backfill never takes the worker's CPU or storage for long. */
export const BACKFILL_PAUSE_MS = 200;
/** A running backfill whose progress has not moved for this long has lost its job; a trigger takes it over. */
export const BACKFILL_STALE_MS = 5 * 60 * 1000;
const LOCK_TTL_S = 60;
const PROGRESS_TTL_S = 90 * 24 * 60 * 60;

/** A page found another page (or a trigger) holding the lock: the worker delivers the job again later. */
export class NameplateStillsBackfillBusyError extends Error {
	constructor() {
		super('the name banner stills backfill is busy');
		this.name = 'NameplateStillsBackfillBusyError';
	}
}

export interface NameplateStillsBackfillProgress {
	/** `failed`: the run's job gave up (its last delivery failed); a trigger starts again. */
	state: 'idle' | 'running' | 'done' | 'failed';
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
	kv: Pick<IKVProvider, 'get' | 'set' | 'acquireLock' | 'releaseLock' | 'zscore'>;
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
	 * Starts a run, or answers that one is already moving. A run that is done or failed starts over (skipping every
	 * banner that has its still); a running one that stopped moving is taken over from its cursor. Answers at once:
	 * the work is queued. It takes the page lock for its own write, so it never interleaves with a page: a page that
	 * holds it is a run that is moving.
	 */
	async trigger(): Promise<{accepted: boolean; progress: NameplateStillsBackfillProgress}> {
		const token = randomUUID();
		if (!(await this.deps.kv.acquireLock(BACKFILL_LOCK_KEY, token, LOCK_TTL_S))) {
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
			try {
				await this.deps.worker.addJob(BACKFILL_NAMEPLATE_STILLS_TASK, {run_id: next.run_id});
			} catch (error) {
				// No job is alive: the run must not stay `running`.
				await this.write({...next, state: 'failed', finished_at: new Date(this.clock()).toISOString()});
				throw error;
			}
			this.logger.info(publicProgress(next), 'Name banner stills backfill started');
			return {accepted: true, progress: publicProgress(next)};
		} finally {
			await this.deps.kv.releaseLock(BACKFILL_LOCK_KEY, token).catch(() => false);
		}
	}

	/**
	 * The worker task: one page of the run `runId`, then the job for the next page. A job of a run that was taken over
	 * stops without writing. A page that finds the lock held throws, so the worker delivers it again later; on the
	 * job's last delivery (`isLastAttempt`), and when the page itself fails then, the run ends `failed`, so its
	 * progress never stays `running` with no job alive.
	 */
	async runPage(runId: string, attempt: {isLastAttempt: boolean} = {isLastAttempt: false}): Promise<void> {
		const token = randomUUID();
		if (!(await this.deps.kv.acquireLock(BACKFILL_LOCK_KEY, token, LOCK_TTL_S))) {
			if (attempt.isLastAttempt) {
				await this.endFailed(runId);
				return;
			}
			throw new NameplateStillsBackfillBusyError();
		}
		try {
			await this.page(runId);
		} catch (error) {
			if (attempt.isLastAttempt) await this.endFailed(runId);
			throw error;
		} finally {
			await this.deps.kv.releaseLock(BACKFILL_LOCK_KEY, token).catch(() => false);
		}
	}

	private async page(runId: string): Promise<void> {
		let progress = await this.read();
		if (!progress || progress.state !== 'running' || progress.run_id !== runId) return;
		const page = await this.deps.nameplates.scanByIdPage(BACKFILL_PAGE_SIZE, progress.page_state);
		for (const row of page.rows) {
			const outcome = await this.backfillOne(row);
			if (outcome === 'static') continue;
			progress = {...progress, total: progress.total + 1, [outcome]: progress[outcome] + 1};
			progress.updated_at = new Date(this.clock()).toISOString();
			// A superseded chain stops here, before it can overwrite the new chain's progress.
			if (!(await this.writeOwned(runId, progress))) return;
			await this.sleep(BACKFILL_PAUSE_MS);
		}
		const at = new Date(this.clock()).toISOString();
		if (page.pageState === null) {
			progress = {...progress, state: 'done', page_state: null, updated_at: at, finished_at: at};
			if (await this.writeOwned(runId, progress)) {
				this.logger.info(publicProgress(progress), 'Name banner stills backfill finished');
			}
			return;
		}
		progress = {...progress, page_state: page.pageState, updated_at: at};
		if (!(await this.writeOwned(runId, progress))) return;
		await this.deps.worker.addJob(BACKFILL_NAMEPLATE_STILLS_TASK, {run_id: runId});
	}

	/** Ends the run `runId` as `failed`, unless another run owns the progress or it already ended. */
	private async endFailed(runId: string): Promise<void> {
		const progress = await this.read();
		if (!progress || progress.run_id !== runId || progress.state !== 'running') return;
		const at = new Date(this.clock()).toISOString();
		const failed: StoredProgress = {...progress, state: 'failed', updated_at: at, finished_at: at};
		await this.write(failed);
		this.logger.warn(publicProgress(failed), 'Name banner stills backfill failed');
	}

	/** Writes `progress` only while `runId` still owns it; false when a newer run took over. */
	private async writeOwned(runId: string, progress: StoredProgress): Promise<boolean> {
		const current = await this.read();
		if (current?.run_id !== runId) return false;
		await this.write(progress);
		return true;
	}

	private async backfillOne(row: NameplateByIdRow): Promise<Outcome> {
		if (!row.animated || !row.hash.startsWith('a_')) return 'static';
		try {
			if (!row.available) return 'skipped';
			if (await this.stillStored(row)) return 'skipped';
			// Read and encode before any lock: the personal slot lock is short and not renewed.
			const still = await this.makeStill(row);
			if (!still) return 'skipped';
			if (row.guild_id === PERSONAL_SCOPE) {
				if (row.owner_id == null) return 'skipped';
				return await withCosmeticsLock(this.deps.locks, `cosmetics:personal:${createUserID(row.owner_id)}`, () =>
					this.storePersonal(row, row.owner_id!, still),
				);
			}
			return await this.storeCommunity(row, still);
		} catch (error) {
			// No id at all: the backfill logs counts only.
			this.logger.warn({error}, 'A name banner still could not be backfilled');
			return 'failed';
		}
	}

	/**
	 * Under the owner's slot lock, the lock the settle cron deletes under: only a picture its available by-id row and
	 * its active slot both name, and that is not waiting in the retired set, gets its still. Rows read again here;
	 * only the checks and the PUT run under the lock.
	 */
	private async storePersonal(row: NameplateByIdRow, ownerId: bigint, still: Buffer): Promise<Outcome> {
		const byId = await this.deps.nameplates.getById(row.nameplate_id);
		if (!byId?.available || byId.hash !== row.hash || byId.guild_id !== PERSONAL_SCOPE) return 'skipped';
		const slot = (await this.deps.slots.listSlots(createUserID(ownerId))).find(
			(candidate) => candidate.nameplate_id === row.nameplate_id,
		);
		if (slot?.state !== 'active' || slot.hash !== row.hash) return 'skipped';
		const retired = await this.deps.kv.zscore(PERSONAL_RETIRED_KEY, personalStorageKey(row.nameplate_id, row.hash));
		if (retired !== null) return 'skipped';
		if (await this.stillStored(row)) return 'skipped';
		await this.deps.images.storeStill(row.nameplate_id, row.hash, still);
		return 'done';
	}

	/** A community or instance banner: available with this picture before the write, and still so after it. */
	private async storeCommunity(row: NameplateByIdRow, still: Buffer): Promise<Outcome> {
		const before = await this.deps.nameplates.getById(row.nameplate_id);
		if (!before?.available || before.hash !== row.hash) return 'skipped';
		await this.deps.images.storeStill(row.nameplate_id, row.hash, still);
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

	/** The upload's own path: the stored animation and its first frame; null when the animation is not stored. */
	private async makeStill(row: NameplateByIdRow): Promise<Buffer | null> {
		let animation: Uint8Array;
		try {
			animation = await this.deps.storage.readObject(Config.s3.buckets.cdn, animationKey(row.nameplate_id, row.hash));
		} catch {
			return null;
		}
		return encodeNameplateStill(Buffer.from(animation));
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
