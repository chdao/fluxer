// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Game icons, the server's side (spec 6.3): answers a validation from the per-process LRU or the table, fetches
 * a never-seen game from Steam as one flight per app id across all processes, bounds what a validation waits,
 * applies the lifetimes and both rate limits, refreshes rows in the worker and sweeps retired blobs daily.
 *
 * Privacy (spec 5.4): nothing here logs a user id. Fetch logs carry the app id, the state and timings.
 * Rows from the LRU are shared by reference: they are never mutated, only replaced.
 */

import {randomUUID} from 'node:crypto';
import type {UserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import type {GameIconBudget} from '@app/api/game_icons/GameIconBudget';
import {type EncodedGameIcon, encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import type {GameIconLru} from '@app/api/game_icons/GameIconLru';
import type {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import type {SteamIconFetcher, SteamImage, SteamLookup} from '@app/api/game_icons/SteamIconFetcher';
import type {IAssetDeletionQueue} from '@app/api/infrastructure/IAssetDeletionQueue';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {Logger} from '@app/api/Logger';
import type {WorkerTaskName} from '@app/api/worker/WorkerLaneConfig';
import {
	GAME_ICON_BUDGET_EMPTY_RETRY_MS,
	GAME_ICON_FAILED_BASE_MS,
	GAME_ICON_FAILED_MAX_MS,
	GAME_ICON_LOCK_TTL_S,
	GAME_ICON_LRU_MAX,
	GAME_ICON_NONE_RECHECK_MS,
	GAME_ICON_OK_RECHECK_MS,
	GAME_ICON_RETIRED_KEEP_MS,
	GAME_ICON_VALIDATION_BUDGET_MS,
	type GameIconSource,
	STEAM_APP_ID_MAX,
	STEAM_APP_ID_MIN,
} from '@fluxer/constants/src/GameIconConstants';
import type {LoggerInterface} from '@fluxer/logger/src/LoggerInterface';
import type {GameIconRef} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';
import type {IWorkerService} from '@pkgs/worker/src/contracts/IWorkerService';

const SOURCE: GameIconSource = 'steam';
/** How often a validation that found another process's lock looks for the row it is writing. */
const LOCK_WAIT_POLL_MS = 100;
/** The lock is renewed this often while its holder works, well inside `GAME_ICON_LOCK_TTL_S`. */
const LOCK_RENEW_MS = (GAME_ICON_LOCK_TTL_S * 1000) / 3;
/** A process queues one refresh per app within this long, however many validations see the row due. */
const REFRESH_QUEUE_DEDUP_MS = GAME_ICON_LOCK_TTL_S * 1000;

/**
 * Steam requests one `fetchImage` is charged for: the primary host and, after a transport error or 5xx, the
 * fallback. Conservative until the fetcher reports each request it makes; then this becomes a per-request charge.
 */
const STEAM_REQUESTS_PER_IMAGE_FETCH = 2;

export const REFRESH_GAME_ICON_TASK = 'refreshGameIcon' satisfies WorkerTaskName;

/** `game-icons/steam/<hash>` in `Config.s3.buckets.cdn`. */
export function gameIconStorageKey(hash: string): string {
	return `game-icons/${SOURCE}/${hash}`;
}

/** The media host URL viewers load, which a deletion also purges from the CDN. */
export function gameIconCdnUrl(hash: string): string {
	return `${Config.endpoints.media}/game-icons/${SOURCE}/${hash}.webp`;
}

function lockKey(appId: number): string {
	return `game_icon:${SOURCE}:${appId}`;
}

function isSteamAppId(appId: number): boolean {
	return Number.isSafeInteger(appId) && appId >= STEAM_APP_ID_MIN && appId <= STEAM_APP_ID_MAX;
}

function refOf(row: GameIconRow | null): GameIconRef | null {
	return row?.state === 'ok' && row.hash ? {source: SOURCE, hash: row.hash} : null;
}

/** `failures` consecutive failures wait 1 h, 2 h, 4 h, … up to 24 h. */
function failedBackoffMs(failures: number): number {
	return Math.min(GAME_ICON_FAILED_BASE_MS * 2 ** Math.max(0, failures - 1), GAME_ICON_FAILED_MAX_MS);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface GameIconServiceDeps {
	repository: GameIconRepository;
	lru: GameIconLru;
	fetcher: SteamIconFetcher;
	storage: IStorageService;
	kv: IKVProvider;
	budget: GameIconBudget;
	worker: IWorkerService<WorkerTaskName>;
	deletions: IAssetDeletionQueue;
	clock?: () => number;
	logger?: LoggerInterface;
	/**
	 * Whether Steam may be asked at all (plan Decision 7: `feature_game_icons` at 0 for everyone means no Steam
	 * request). Stored rows are still answered. Defaults to always.
	 */
	fetchingAllowed?: () => boolean;
	/** The re-encoder; tests replace it to exercise a rejection. */
	encode?: (bytes: Buffer) => Promise<EncodedGameIcon>;
}

/** The single-flight lock, renewed while held. `stillHeld` is asked right before any write. */
class LockLease {
	private lost = false;
	private released = false;
	private timer: ReturnType<typeof setTimeout> | null = null;

	private constructor(
		private readonly kv: IKVProvider,
		private readonly key: string,
		private readonly token: string,
	) {}

	static async acquire(kv: IKVProvider, key: string): Promise<LockLease | null> {
		const token = randomUUID();
		if (!(await kv.acquireLock(key, token, GAME_ICON_LOCK_TTL_S))) return null;
		const lease = new LockLease(kv, key, token);
		lease.scheduleRenewal();
		return lease;
	}

	private scheduleRenewal(): void {
		this.timer = setTimeout(() => {
			void this.renew().then((held) => {
				if (held && !this.released) this.scheduleRenewal();
			});
		}, LOCK_RENEW_MS);
		this.timer.unref?.();
	}

	private async renew(): Promise<boolean> {
		if (this.lost || this.released) return false;
		const held = await this.kv.extendLock(this.key, this.token, GAME_ICON_LOCK_TTL_S).catch(() => false);
		if (!held) this.lost = true;
		return held;
	}

	/** Extends the lock and says whether this holder still has it; a holder that lost it must not write. */
	async stillHeld(): Promise<boolean> {
		return this.renew();
	}

	async release(): Promise<void> {
		this.released = true;
		if (this.timer) clearTimeout(this.timer);
		if (!this.lost) await this.kv.releaseLock(this.key, this.token).catch(() => false);
	}
}

/** What a fetch decided, before the lock and the block are checked again. */
interface FetchOutcome {
	row: GameIconRow;
	/** A blob this fetch uploaded, to be removed again if the outcome is discarded. */
	uploadedHash: string | null;
	/** A retired blob displaced by this outcome, to delete once it is written (if no other row uses it). */
	displacedHash: string | null;
}

export class GameIconService {
	private readonly repository: GameIconRepository;
	private readonly lru: GameIconLru;
	private readonly fetcher: SteamIconFetcher;
	private readonly storage: IStorageService;
	private readonly kv: IKVProvider;
	private readonly budget: GameIconBudget;
	private readonly worker: IWorkerService<WorkerTaskName>;
	private readonly deletions: IAssetDeletionQueue;
	private readonly clock: () => number;
	private readonly logger: LoggerInterface;
	private readonly fetchingAllowed: () => boolean;
	private readonly encode: (bytes: Buffer) => Promise<EncodedGameIcon>;
	/** Validation misses running in this process, by app id: a second validation joins the first. */
	private readonly flights = new Map<number, Promise<GameIconRow | null>>();
	private readonly refreshQueuedAt = new Map<number, number>();

	constructor(deps: GameIconServiceDeps) {
		this.repository = deps.repository;
		this.lru = deps.lru;
		this.fetcher = deps.fetcher;
		this.storage = deps.storage;
		this.kv = deps.kv;
		this.budget = deps.budget;
		this.worker = deps.worker;
		this.deletions = deps.deletions;
		this.clock = deps.clock ?? (() => Date.now());
		this.logger = deps.logger ?? Logger;
		this.fetchingAllowed = deps.fetchingAllowed ?? (() => true);
		this.encode = deps.encode ?? encodeGameIcon;
	}

	/**
	 * The icon for a validation (spec 6.3 steps 2 and 3). Never waits more than `GAME_ICON_VALIDATION_BUDGET_MS`
	 * and never throws: a slow fetch goes on in the background and its row serves the next validation.
	 */
	async resolveForValidation(userId: UserID, appId: number): Promise<GameIconRef | null> {
		if (!isSteamAppId(appId)) return null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), GAME_ICON_VALIDATION_BUDGET_MS);
		});
		const answer = this.resolve(userId, appId).catch((error: unknown) => {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon resolution failed');
			return null;
		});
		try {
			return await Promise.race([answer, timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** The stored icon only, from the LRU and the table (spec 6.7). Never fetches and never queues. */
	async lookupStored(appId: number): Promise<GameIconRef | null> {
		if (!isSteamAppId(appId)) return null;
		return refOf(await this.readRow(appId));
	}

	/**
	 * The worker task's body: re-checks one row with Steam under the lock. A row that is blocked or not yet due,
	 * or a lock another holder has, makes no request, so duplicate jobs are cheap. Answers the row as it now is
	 * (`null` only for an app that has no row while another holder is fetching it).
	 */
	async refresh(appId: number): Promise<GameIconRow | null> {
		if (!isSteamAppId(appId)) return null;
		if (!this.fetchingAllowed()) return this.repository.get(SOURCE, BigInt(appId));
		const lease = await LockLease.acquire(this.kv, lockKey(appId));
		if (!lease) return this.repository.get(SOURCE, BigInt(appId));
		try {
			const row = await this.repository.get(SOURCE, BigInt(appId));
			if (row && (row.state === 'blocked' || !this.isDue(row))) {
				this.lru.set(SOURCE, row.app_id, row);
				return row;
			}
			return await this.fetchAndWrite(appId, row, lease);
		} finally {
			await lease.release();
		}
	}

	/**
	 * The daily sweep (plan Decision 3): deletes retired blobs 7 days after they were retired, unless another row
	 * still uses the same content hash, and queues a refresh for `ok` and `none` rows past their check time.
	 */
	async sweep(): Promise<{retiredDeleted: number; refreshesQueued: number}> {
		const now = this.clock();
		const rows = await this.repository.list(SOURCE);
		const deleted = new Set<string>();
		let retiredDeleted = 0;
		let refreshesQueued = 0;
		for (const row of rows) {
			if (row.retired_hash && row.retired_at && row.retired_at.getTime() + GAME_ICON_RETIRED_KEEP_MS <= now) {
				const appId = Number(row.app_id);
				const lease = await LockLease.acquire(this.kv, lockKey(appId));
				if (lease) {
					try {
						const current = await this.repository.get(SOURCE, row.app_id);
						if (current?.retired_hash === row.retired_hash && (await lease.stillHeld())) {
							const hash = row.retired_hash;
							await this.repository.upsert({...current, retired_hash: null, retired_at: null});
							this.lru.forget(SOURCE, row.app_id);
							if (!deleted.has(hash) && !(await this.hashInUse(hash, now))) {
								await this.queueBlobDeletion(hash, 'game_icon_retired');
								deleted.add(hash);
								retiredDeleted++;
							}
						}
					} finally {
						await lease.release();
					}
				}
			}
			if ((row.state === 'ok' || row.state === 'none') && this.isDue(row) && this.fetchingAllowed()) {
				await this.worker.addJob(REFRESH_GAME_ICON_TASK, {source: SOURCE, app_id: row.app_id.toString()});
				refreshesQueued++;
			}
		}
		this.logger.info({source: SOURCE, rows: rows.length, retiredDeleted, refreshesQueued}, 'Swept game icons');
		return {retiredDeleted, refreshesQueued};
	}

	/** Settles when every validation miss this process started has finished. For tests and shutdown. */
	async whenIdle(): Promise<void> {
		while (this.flights.size > 0) await Promise.allSettled([...this.flights.values()]);
	}

	/**
	 * Whether any row still serves `hash` or keeps it as a retired blob that is not yet due. Stored names are
	 * content hashes, so two apps with the same icon share one blob.
	 */
	async hashInUse(hash: string, now = this.clock()): Promise<boolean> {
		const rows = await this.repository.list(SOURCE);
		return rows.some(
			(row) =>
				row.hash === hash ||
				(row.retired_hash === hash && (!row.retired_at || row.retired_at.getTime() + GAME_ICON_RETIRED_KEEP_MS > now)),
		);
	}

	private async resolve(userId: UserID, appId: number): Promise<GameIconRef | null> {
		const row = await this.readRow(appId);
		if (row) return this.answerFromRow(row);
		if (!this.fetchingAllowed()) return null;
		let flight = this.flights.get(appId);
		if (!flight) {
			flight = this.missFlight(userId, appId);
			this.flights.set(appId, flight);
			const started = flight;
			void started.finally(() => {
				if (this.flights.get(appId) === started) this.flights.delete(appId);
			});
		}
		return refOf(await flight);
	}

	/** One miss: the lock, the user's budget, the fetch. Never rejects. */
	private async missFlight(userId: UserID, appId: number): Promise<GameIconRow | null> {
		try {
			const lease = await LockLease.acquire(this.kv, lockKey(appId));
			if (!lease) return await this.waitForRow(appId);
			try {
				// Another process may have written the row since this one read the miss.
				const existing = await this.repository.get(SOURCE, BigInt(appId));
				if (existing) {
					this.lru.set(SOURCE, existing.app_id, existing);
					return existing;
				}
				// The user's budget is taken only for a fetch that will really start, so cached ids never count.
				if (!(await this.budget.takeUserFetch(userId))) return null;
				return await this.fetchAndWrite(appId, null, lease);
			} finally {
				await lease.release();
			}
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon fetch failed');
			return null;
		}
	}

	/** Another process holds the lock: look for the row it writes, for as long as a validation may wait. */
	private async waitForRow(appId: number): Promise<GameIconRow | null> {
		const deadline = this.clock() + GAME_ICON_VALIDATION_BUDGET_MS;
		while (this.clock() < deadline) {
			await sleep(LOCK_WAIT_POLL_MS);
			const row = await this.repository.get(SOURCE, BigInt(appId));
			if (row) {
				this.lru.set(SOURCE, row.app_id, row);
				return row;
			}
		}
		return null;
	}

	private async readRow(appId: number): Promise<GameIconRow | null> {
		const id = BigInt(appId);
		const cached = this.lru.get(SOURCE, id);
		if (cached !== undefined) return cached;
		const row = await this.repository.get(SOURCE, id);
		this.lru.set(SOURCE, id, row);
		return row;
	}

	private answerFromRow(row: GameIconRow): GameIconRef | null {
		if (row.state !== 'blocked' && this.isDue(row)) this.queueRefresh(Number(row.app_id));
		return refOf(row);
	}

	private isDue(row: GameIconRow): boolean {
		if (row.state === 'blocked') return false;
		return !row.next_check_at || row.next_check_at.getTime() <= this.clock();
	}

	/** Queued in the background; a failure to enqueue is logged and the next validation tries again. */
	private queueRefresh(appId: number): void {
		if (!this.fetchingAllowed()) return;
		const now = this.clock();
		const last = this.refreshQueuedAt.get(appId);
		if (last !== undefined && now - last < REFRESH_QUEUE_DEDUP_MS) return;
		if (this.refreshQueuedAt.size >= GAME_ICON_LRU_MAX) this.refreshQueuedAt.clear();
		this.refreshQueuedAt.set(appId, now);
		this.worker.addJob(REFRESH_GAME_ICON_TASK, {source: SOURCE, app_id: String(appId)}).catch((error: unknown) => {
			this.refreshQueuedAt.delete(appId);
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Could not queue a game icon refresh');
		});
	}

	/** Asks Steam, under `lease`, and writes the outcome unless the lock was lost or the row was blocked. */
	private async fetchAndWrite(appId: number, previous: GameIconRow | null, lease: LockLease): Promise<GameIconRow> {
		const started = this.clock();
		const outcome = await this.fetch(appId, previous);
		const written = await this.write(appId, outcome, lease);
		this.logger.info(
			{source: SOURCE, app_id: appId, state: written.state, duration_ms: this.clock() - started},
			'Fetched game icon',
		);
		return written;
	}

	private async fetch(appId: number, previous: GameIconRow | null): Promise<FetchOutcome> {
		const plain = (row: GameIconRow): FetchOutcome => ({row, uploadedHash: null, displacedHash: null});
		if (!(await this.budget.takeSteamRequest())) return plain(this.budgetEmptyRow(appId, previous));

		let lookup: SteamLookup;
		try {
			lookup = await this.fetcher.lookup(appId);
		} catch (error) {
			// `GameIconUrlRefused` (a bug, never a Steam answer) and anything unexpected are a retried failure.
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon lookup threw');
			lookup = {kind: 'failed', reason: 'transport'};
		}
		if (lookup.kind === 'failed') return plain(this.failedRow(appId, previous));
		if (lookup.kind === 'none') return this.withRetirement(previous, null, this.noneRow(appId, previous), null);

		const {communityIcon} = lookup;
		if (previous?.state === 'ok' && previous.hash && previous.steam_icon === communityIcon) {
			// Steam's icon is unchanged: no image request.
			return plain(this.okRow(appId, previous, previous.hash, communityIcon));
		}
		if (!(await this.takeImageBudget())) return plain(this.budgetEmptyRow(appId, previous));

		let image: SteamImage;
		try {
			image = await this.fetcher.fetchImage(appId, communityIcon);
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon image fetch threw');
			image = {kind: 'failed', reason: 'transport'};
		}
		if (image.kind === 'failed') return plain(this.failedRow(appId, previous));

		let encoded: EncodedGameIcon;
		try {
			encoded = await this.encode(image.bytes);
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon could not be re-encoded');
			return plain(this.failedRow(appId, previous));
		}
		try {
			await this.storage.uploadObject({
				bucket: Config.s3.buckets.cdn,
				key: gameIconStorageKey(encoded.hash),
				body: encoded.webp,
				contentType: 'image/webp',
			});
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon could not be stored');
			return plain(this.failedRow(appId, previous));
		}
		const uploaded = previous?.hash === encoded.hash ? null : encoded.hash;
		return this.withRetirement(
			previous,
			encoded.hash,
			this.okRow(appId, previous, encoded.hash, communityIcon),
			uploaded,
		);
	}

	/** Charges the image fetch to the instance budget; see `STEAM_REQUESTS_PER_IMAGE_FETCH`. */
	private async takeImageBudget(): Promise<boolean> {
		for (let i = 0; i < STEAM_REQUESTS_PER_IMAGE_FETCH; i++) {
			if (!(await this.budget.takeSteamRequest())) return false;
		}
		return true;
	}

	/**
	 * Moves the previous row's blob to `retired_*` when the new row no longer serves it. A blob already retired
	 * and not yet swept is displaced: it is deleted after the write, unless another row uses it.
	 */
	private withRetirement(
		previous: GameIconRow | null,
		newHash: string | null,
		next: GameIconRow,
		uploadedHash: string | null,
	): FetchOutcome {
		const oldHash = previous?.hash ?? null;
		if (!oldHash || oldHash === newHash) return {row: next, uploadedHash, displacedHash: null};
		const priorRetired = previous?.retired_hash ?? null;
		const displaced = priorRetired && priorRetired !== oldHash && priorRetired !== newHash ? priorRetired : null;
		return {
			row: {...next, retired_hash: oldHash, retired_at: new Date(this.clock())},
			uploadedHash,
			displacedHash: displaced,
		};
	}

	private async write(appId: number, outcome: FetchOutcome, lease: LockLease): Promise<GameIconRow> {
		// Re-read before writing: an admin block made while this fetch ran wins (spec 6.6, plan Task 8).
		const current = await this.repository.get(SOURCE, BigInt(appId));
		const lost = !(await lease.stillHeld());
		if (lost || current?.state === 'blocked') {
			if (lost) this.logger.warn({source: SOURCE, app_id: appId}, 'Game icon lock lost; result discarded');
			if (outcome.uploadedHash && !(await this.hashInUse(outcome.uploadedHash))) {
				await this.queueBlobDeletion(outcome.uploadedHash, 'game_icon_discarded');
			}
			if (current) this.lru.set(SOURCE, current.app_id, current);
			else this.lru.forget(SOURCE, BigInt(appId));
			return current ?? outcome.row;
		}
		await this.repository.upsert(outcome.row);
		this.lru.set(SOURCE, outcome.row.app_id, outcome.row);
		if (outcome.displacedHash && !(await this.hashInUse(outcome.displacedHash))) {
			await this.queueBlobDeletion(outcome.displacedHash, 'game_icon_retired');
		}
		return outcome.row;
	}

	private async queueBlobDeletion(hash: string, reason: string): Promise<void> {
		await this.deletions.queueDeletion({s3Key: gameIconStorageKey(hash), cdnUrl: gameIconCdnUrl(hash), reason});
	}

	private baseRow(appId: number, previous: GameIconRow | null): GameIconRow {
		return {
			source: SOURCE,
			app_id: BigInt(appId),
			state: 'failed',
			hash: null,
			steam_icon: previous?.steam_icon ?? null,
			checked_at: new Date(this.clock()),
			next_check_at: null,
			failures: 0,
			retired_hash: previous?.retired_hash ?? null,
			retired_at: previous?.retired_at ?? null,
		};
	}

	private okRow(appId: number, previous: GameIconRow | null, hash: string, communityIcon: string): GameIconRow {
		return {
			...this.baseRow(appId, previous),
			state: 'ok',
			hash,
			steam_icon: communityIcon,
			next_check_at: new Date(this.clock() + GAME_ICON_OK_RECHECK_MS),
		};
	}

	private noneRow(appId: number, previous: GameIconRow | null): GameIconRow {
		return {
			...this.baseRow(appId, previous),
			state: 'none',
			steam_icon: null,
			next_check_at: new Date(this.clock() + GAME_ICON_NONE_RECHECK_MS),
		};
	}

	/**
	 * A transport error, 5xx or bad image: retried after 1 h, doubling to 24 h. An `ok` row keeps serving its
	 * icon meanwhile (a transient Steam error is no reason to take a working icon away).
	 */
	private failedRow(appId: number, previous: GameIconRow | null): GameIconRow {
		const failures = (previous?.failures ?? 0) + 1;
		const nextCheckAt = new Date(this.clock() + failedBackoffMs(failures));
		if (previous?.state === 'ok') return {...previous, failures, next_check_at: nextCheckAt};
		return {...this.baseRow(appId, previous), failures, next_check_at: nextCheckAt};
	}

	/**
	 * The instance budget was empty (plan Decision 8): retried after 10 minutes, not counted as a failure, never
	 * `none`. A row that already answers (`ok` or `none`) keeps its state and only moves its check time.
	 */
	private budgetEmptyRow(appId: number, previous: GameIconRow | null): GameIconRow {
		const nextCheckAt = new Date(this.clock() + GAME_ICON_BUDGET_EMPTY_RETRY_MS);
		if (previous && (previous.state === 'ok' || previous.state === 'none')) {
			return {...previous, next_check_at: nextCheckAt};
		}
		return {...this.baseRow(appId, previous), failures: previous?.failures ?? 0, next_check_at: nextCheckAt};
	}
}
