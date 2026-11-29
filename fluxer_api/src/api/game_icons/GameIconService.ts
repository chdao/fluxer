// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Game icons, the server's side (spec 6.3): answers a validation from the per-process LRU or the table, fetches
 * a never-seen game from Steam as one flight per app id across all processes, bounds what a validation waits,
 * applies the lifetimes and both rate limits, refreshes rows in the worker, sweeps daily, and blocks.
 *
 * Every write to a row happens under the KV lock `game_icon:steam:<id>`: fetches, the sweep, `block` and
 * `unblock` alike. A writer re-reads the row under the lock and never turns a `blocked` row back.
 *
 * Covers (the top square of Steam's library capsule) ride on the icon: they are fetched in the same flight, under
 * the same lock and budgets (one more Steam request), stored in the same path family, retired, swept and blocked
 * like icons. A cover that is missing, malformed, refused or not fetched never changes the icon's outcome.
 *
 * Blobs are content-addressed and may be shared by several rows. Nothing here deletes a blob directly: deletions
 * go through the asset deletion queue, which checks again when it runs (`createGameIconStorageKeyCheck`). A blob a
 * discarded fetch uploaded is left in place and becomes a candidate the sweep collects after 7 days if no row
 * uses it by then.
 *
 * Privacy (spec 5.4): nothing here logs a user id. Fetch logs carry the app id, the state and timings.
 * Rows from the LRU are shared by reference: they are never mutated, only replaced.
 */

import {randomUUID} from 'node:crypto';
import type {UserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import {gameIconCdnUrl, gameIconHashesInUse, gameIconStorageKey} from '@app/api/game_icons/GameIconBlobs';
import {type GameIconBudget, type SteamRequestPurpose, steamRequestLimit} from '@app/api/game_icons/GameIconBudget';
import {type EncodedGameIcon, encodeGameCover, encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import type {GameIconLru} from '@app/api/game_icons/GameIconLru';
import type {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import type {SteamCover, SteamIconFetcher, SteamImage, SteamLookup} from '@app/api/game_icons/SteamIconFetcher';
import type {IAssetDeletionQueue} from '@app/api/infrastructure/IAssetDeletionQueue';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {Logger} from '@app/api/Logger';
import type {WorkerTaskName} from '@app/api/worker/WorkerLaneConfig';
import {
	GAME_COVER_VALIDATION_WAIT_MS,
	GAME_ICON_BUDGET_EMPTY_RETRY_MS,
	GAME_ICON_FAILED_BASE_MS,
	GAME_ICON_FAILED_MAX_MS,
	GAME_ICON_LOCK_TTL_S,
	GAME_ICON_LRU_MAX,
	GAME_ICON_NONE_RECHECK_MS,
	GAME_ICON_OK_RECHECK_MS,
	GAME_ICON_RETIRED_KEEP_MS,
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE,
	GAME_ICON_VALIDATION_BUDGET_MS,
	type GameIconSource,
	type GameIconState,
	STEAM_APP_ID_MAX,
	STEAM_APP_ID_MIN,
} from '@fluxer/constants/src/GameIconConstants';
import type {LoggerInterface} from '@fluxer/logger/src/LoggerInterface';
import type {GameIconRef} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';
import type {IWorkerService} from '@pkgs/worker/src/contracts/IWorkerService';

export {gameIconCdnUrl, gameIconStorageKey} from '@app/api/game_icons/GameIconBlobs';

const SOURCE: GameIconSource = 'steam';
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a waiter (a validation behind another process's lock, or `block`) looks again. */
const LOCK_WAIT_POLL_MS = 100;
/** The lock is renewed this often while its holder works, well inside `GAME_ICON_LOCK_TTL_S`. */
const LOCK_RENEW_MS = (GAME_ICON_LOCK_TTL_S * 1000) / 3;
/** A process queues one refresh per app within this long, however many validations see the row due. */
const REFRESH_QUEUE_DEDUP_MS = GAME_ICON_LOCK_TTL_S * 1000;
/** A validation flight that never settles (a hung KV) is forgotten after this, so later validations retry. */
const FLIGHT_MAX_MS = 2 * GAME_ICON_LOCK_TTL_S * 1000;
/**
 * The cover wait of a validation ends this long before the validation's budget does, so the answer (icon and
 * cover, or the icon alone) is in before `resolveForValidation` gives up on it at `GAME_ICON_VALIDATION_BUDGET_MS`.
 */
const COVER_WAIT_BUDGET_MARGIN_MS = 100;
/** How long `block` and `unblock` wait for a running fetch: the lock's lifetime plus a margin. */
export const BLOCK_LOCK_WAIT_MS = (GAME_ICON_LOCK_TTL_S + 5) * 1000;

/**
 * Steam requests one `fetchImage` is charged for: the primary host and, after a transport error or 5xx, the
 * fallback. The fetcher's `onRequest` reports each request only as it is made and cannot refuse one, so the
 * fallback is paid for up front; an image fetch that needs only the primary over-counts by one.
 */
const STEAM_REQUESTS_PER_IMAGE_FETCH = 2;

/**
 * At most this many refresh jobs per hourly pass (plan Decision 3, amended 2026-11-28), queued to run at once.
 * The worker implements `runAt` by NAK with a delay, and a delayed message keeps counting against its lane's
 * `maxAckPending` (100 on `batch`), so a pass never spaces jobs out: it queues only what Steam can take at once.
 *
 * The cap is the third of each minute's Steam budget that first fetches may not use (30 - 20 = 10 requests). A
 * typical refresh (icon unchanged, blob stored) is one lookup, so a pass fits in that third and never refuses a
 * first fetch; a refresh that also fetches the cover (a row stored before covers existed, or a changed cover) is
 * two. If every icon and cover changed (four requests each: the lookup, `STEAM_REQUESTS_PER_IMAGE_FETCH` and the
 * cover) it is more than one minute's budget, and a refresh or a cover the budget refuses is only retried 10
 * minutes later. Over a day that is at most 240 refreshes and 960 requests, under a third of the daily 3,000, so
 * the rest stays for first fetches and the refreshes validations queue. Rows past the cap are the least overdue:
 * the next pass, or a validation, refreshes them.
 */
export const REFRESH_PASS_CAP =
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE - steamRequestLimit('first_fetch', GAME_ICON_STEAM_REQUESTS_PER_MINUTE);
/** Rows the refresh pass reads per query, so it never holds the whole partition. */
const REFRESH_PASS_PAGE_ROWS = 1_000;
/**
 * A `none` or `failed` row whose `checked_at` is older than this is deleted by the sweep. Those rows are only
 * re-checked when a validation finds them due (the refresh pass takes `ok` rows only), so `checked_at` that old
 * means nobody has played the game for at least 90 days less one re-check period.
 */
export const GAME_ICON_UNUSED_ROW_KEEP_MS = 90 * DAY_MS;

/**
 * A cover that could not be fetched or stored for a passing reason (a transport error, a refused redirect, a
 * storage error) is asked again after this, not after the 30 days of an `ok` row. No doubling: it is the longest
 * back-off of a failed icon, so a cover host that stays down costs at most one lookup and one cover request per
 * played game a day, while the icon keeps serving.
 */
const GAME_COVER_RETRY_MS = GAME_ICON_FAILED_MAX_MS;

/** Blobs no row may use any more, with the time they stopped being used: collected by the sweep. */
const BLOB_CANDIDATES_KEY = `game_icon:blob_candidates:${SOURCE}`;

export const REFRESH_GAME_ICON_TASK = 'refreshGameIcon' satisfies WorkerTaskName;

/** Most overdue first, then by app id (an `ok` row always has a check time; none counts as the oldest). */
function byOverdue(a: GameIconRow, b: GameIconRow): number {
	return (a.next_check_at?.getTime() ?? 0) - (b.next_check_at?.getTime() ?? 0) || (a.app_id < b.app_id ? -1 : 1);
}

/** `block` or `unblock` could not take the app's lock within `BLOCK_LOCK_WAIT_MS`. Retry later. */
export class GameIconBusyError extends Error {
	constructor() {
		super('game icon is busy');
		this.name = 'GameIconBusyError';
	}
}

function lockKey(appId: number): string {
	return `game_icon:${SOURCE}:${appId}`;
}

function isSteamAppId(appId: number): boolean {
	return Number.isSafeInteger(appId) && appId >= STEAM_APP_ID_MIN && appId <= STEAM_APP_ID_MAX;
}

function refOf(row: GameIconRow | null): GameIconRef | null {
	if (row?.state !== 'ok' || !row.hash) return null;
	return row.cover_hash ? {source: SOURCE, hash: row.hash, cover: row.cover_hash} : {source: SOURCE, hash: row.hash};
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
	/** The cover's crop and re-encode; tests replace it to exercise a rejection. */
	encodeCover?: (bytes: Buffer) => Promise<EncodedGameIcon>;
}

/**
 * The single-flight lock, renewed while held. A renewal that errors is retried once; only an answer that the
 * lock is no longer ours marks it lost. `stillHeld` is asked right before any write and is `false` whenever the
 * lock cannot be confirmed, so the holder then discards rather than writes.
 */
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

	/** Waits for the lock up to `waitMs`, polling; `null` if it never came free. */
	static async acquireWaiting(kv: IKVProvider, key: string, waitMs: number, clock: () => number) {
		const deadline = clock() + waitMs;
		for (;;) {
			const lease = await LockLease.acquire(kv, key);
			if (lease || clock() >= deadline) return lease;
			await sleep(LOCK_WAIT_POLL_MS);
		}
	}

	private scheduleRenewal(): void {
		this.timer = setTimeout(() => {
			void this.renew().then(() => {
				if (!this.lost && !this.released) this.scheduleRenewal();
			});
		}, LOCK_RENEW_MS);
		this.timer.unref?.();
	}

	private async extendOnce(): Promise<boolean | 'unknown'> {
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				return await this.kv.extendLock(this.key, this.token, GAME_ICON_LOCK_TTL_S);
			} catch {
				// Retried once; a second error leaves the answer unknown.
			}
		}
		return 'unknown';
	}

	private async renew(): Promise<boolean> {
		if (this.lost || this.released) return false;
		const held = await this.extendOnce();
		if (held === false) this.lost = true;
		return held === true;
	}

	async stillHeld(): Promise<boolean> {
		return this.renew();
	}

	/** Token-checked, so releasing a lock that was lost to another holder leaves theirs alone. */
	async release(): Promise<void> {
		this.released = true;
		if (this.timer) clearTimeout(this.timer);
		await this.kv.releaseLock(this.key, this.token).catch(() => false);
	}
}

/** What a fetch decided, before the lock and the block are checked again. */
interface FetchOutcome {
	row: GameIconRow;
	/** Blobs this fetch uploaded that the row did not serve before (icon, cover), collected if discarded. */
	uploadedHashes: Array<string>;
	/** Retired blobs pushed out of `retired_*` or `retired_cover_*` by this outcome, with when they were retired. */
	displaced: Array<{hash: string; retiredAt: number}>;
	/** A cover still to fetch once this outcome is written (a validation waits for it only briefly). */
	pendingCover?: {libraryCapsule: string};
}

/** What the first write of a fetch answered, and the row once its cover (if any) has been fetched too. */
interface WrittenFetch {
	first: GameIconRow | null;
	final: Promise<GameIconRow | null>;
	/** Whether `final` is a cover fetch still running over `first` (otherwise it is `first` itself). */
	coverPending: boolean;
}

/** The cover columns a fetch decided, and what it uploaded. */
interface CoverOutcome {
	coverHash: string | null;
	steamCover: string | null;
	uploadedHash: string | null;
	/** When the cover could not be decided now (budget, transport): ask Steam again this soon, not in 30 days. */
	retryInMs: number | null;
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
	private readonly encodeCover: (bytes: Buffer) => Promise<EncodedGameIcon>;
	/** Validation misses running in this process, by app id: a second validation joins the first. */
	private readonly flights = new Map<number, Promise<GameIconRow | null>>();
	private readonly refreshQueuedAt = new Map<number, number>();
	/** Cover fetches still running after the icon was written and answered. */
	private readonly coverTasks = new Set<Promise<unknown>>();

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
		this.encodeCover = deps.encodeCover ?? encodeGameCover;
	}

	/**
	 * The icon for a validation (spec 6.3 steps 2 and 3). Never waits more than `GAME_ICON_VALIDATION_BUDGET_MS`
	 * and never throws: a slow fetch goes on in the background and its row serves the next validation. A first
	 * fetch that has written the icon waits for its cover too, briefly (`coverIfQuick`), so the first activity of a
	 * game can carry both.
	 */
	async resolveForValidation(userId: UserID, appId: number): Promise<GameIconRef | null> {
		if (!isSteamAppId(appId)) return null;
		const deadline = this.clock() + GAME_ICON_VALIDATION_BUDGET_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), GAME_ICON_VALIDATION_BUDGET_MS);
		});
		const answer = this.resolve(userId, appId, deadline).catch((error: unknown) => {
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
	 * The worker task's body: re-checks one row with Steam under the lock. A row that is blocked or not yet due
	 * (decided from the row re-read under the lock), or a lock another holder has, makes no request, so
	 * duplicate jobs are cheap. Answers the row as it now is.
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
			// Only the icons people already see may use the refresh third of the Steam budget. A re-check of a
			// `none` or `failed` row is a player asking about a game again, so it is paid like a first fetch.
			const purpose: SteamRequestPurpose = row?.state === 'ok' ? 'refresh' : 'first_fetch';
			const {first, final} = await this.fetchAndWrite(appId, row, lease, purpose);
			return (await final) ?? first ?? (await this.repository.get(SOURCE, BigInt(appId)));
		} finally {
			await lease.release();
		}
	}

	/**
	 * Blocks an app (spec 6.6): under the app's lock, waiting for a running fetch to finish, the row becomes
	 * `blocked` (created if absent) and serves nothing; this process forgets it, and its icon and cover blobs are
	 * queued for deletion (each kept if another row still uses it). Throws `GameIconBusyError` if the lock never
	 * came free. Answers the blocked row, `previousHash` and `previousCoverHash`, the icon and cover it named until
	 * now (`null` if none), for the audit log.
	 */
	async block(
		appId: number,
	): Promise<{row: GameIconRow; previousHash: string | null; previousCoverHash: string | null}> {
		if (!isSteamAppId(appId)) throw new RangeError('steam app id out of range');
		return this.withAppLock(appId, async (lease) => {
			const current = await this.repository.get(SOURCE, BigInt(appId));
			const blocked: GameIconRow = {
				source: SOURCE,
				app_id: BigInt(appId),
				state: 'blocked',
				hash: null,
				steam_icon: current?.steam_icon ?? null,
				checked_at: current?.checked_at ?? null,
				next_check_at: null,
				failures: 0,
				retired_hash: current?.retired_hash ?? null,
				retired_at: current?.retired_at ?? null,
				cover_hash: null,
				steam_cover: current?.steam_cover ?? null,
				retired_cover_hash: current?.retired_cover_hash ?? null,
				retired_cover_at: current?.retired_cover_at ?? null,
			};
			if (!(await lease.stillHeld())) throw new GameIconBusyError();
			await this.repository.upsert(blocked);
			this.lru.forget(SOURCE, blocked.app_id);
			if (current?.hash) await this.queueBlobDeletion(current.hash, 'game_icon_blocked');
			// Whatever the state: a row an older API blocked may still name a cover.
			if (current?.cover_hash && current.cover_hash !== current.hash) {
				await this.queueBlobDeletion(current.cover_hash, 'game_icon_blocked');
			}
			this.logger.info({source: SOURCE, app_id: appId, state: 'blocked'}, 'Blocked game icon');
			return {row: blocked, previousHash: current?.hash ?? null, previousCoverHash: current?.cover_hash ?? null};
		});
	}

	/**
	 * Lifts a block: under the lock, a `blocked` row is deleted, so the next validation fetches the app as new.
	 * `false` (and nothing changed) when the row was not blocked. Throws `GameIconBusyError` like `block`.
	 */
	async unblock(appId: number): Promise<boolean> {
		if (!isSteamAppId(appId)) throw new RangeError('steam app id out of range');
		return this.withAppLock(appId, async (lease) => {
			const current = await this.repository.get(SOURCE, BigInt(appId));
			if (current?.state !== 'blocked') return false;
			if (!(await lease.stillHeld())) throw new GameIconBusyError();
			await this.repository.delete(SOURCE, current.app_id);
			this.lru.forget(SOURCE, current.app_id);
			// The deleted row's retired blobs keep their 7 days as candidates instead of being forgotten.
			if (current.retired_hash) {
				await this.addBlobCandidate(current.retired_hash, current.retired_at?.getTime() ?? this.clock());
			}
			if (current.retired_cover_hash) {
				await this.addBlobCandidate(current.retired_cover_hash, current.retired_cover_at?.getTime() ?? this.clock());
			}
			// A row an older API blocked may still name a cover: nothing else would ever collect that blob.
			if (current.cover_hash) await this.addBlobCandidate(current.cover_hash, this.clock());
			this.logger.info({source: SOURCE, app_id: appId}, 'Unblocked game icon');
			return true;
		});
	}

	/**
	 * One page of the admin list (spec 6.6, amended 2026-11-28): at most `limit` rows with an app id above
	 * `after`, by app id, optionally of one state only. The table is read in pages of `limit` rows, so a request
	 * never holds more than one page; with a state, pages are read until `limit` rows match or the table ends. A
	 * page shorter than `limit` is the last; the next page starts after the last row's app id.
	 */
	async list(options: {state?: GameIconState; limit: number; after?: bigint | null}): Promise<Array<GameIconRow>> {
		const {state, limit} = options;
		const rows: Array<GameIconRow> = [];
		let cursor = options.after ?? null;
		for (;;) {
			const page = await this.repository.listPage(SOURCE, cursor, limit);
			for (const row of page) {
				if (state && row.state !== state) continue;
				rows.push(row);
				if (rows.length === limit) return rows;
			}
			if (page.length < limit) return rows;
			cursor = page[page.length - 1]!.app_id;
		}
	}

	/**
	 * The hourly refresh pass (plan Decision 3, amended 2026-11-28): queues at most `REFRESH_PASS_CAP` refreshes of
	 * `ok` rows past their check time, most overdue first, each to run now (never with `runAt`). The table is read
	 * in pages and only the cap's worth of most overdue rows is kept.
	 */
	async refreshDue(): Promise<{refreshesQueued: number}> {
		if (!this.fetchingAllowed()) return {refreshesQueued: 0};
		const due: Array<GameIconRow> = [];
		let cursor: bigint | null = null;
		for (;;) {
			const page: Array<GameIconRow> = await this.repository.listPage(SOURCE, cursor, REFRESH_PASS_PAGE_ROWS);
			for (const row of page) {
				if (row.state !== 'ok' || !this.isDue(row)) continue;
				due.push(row);
				if (due.length > REFRESH_PASS_CAP) {
					due.sort(byOverdue);
					due.length = REFRESH_PASS_CAP;
				}
			}
			if (page.length < REFRESH_PASS_PAGE_ROWS) break;
			cursor = page[page.length - 1]!.app_id;
		}
		due.sort(byOverdue);
		let refreshesQueued = 0;
		for (const row of due) {
			await this.worker.addJob(REFRESH_GAME_ICON_TASK, {source: SOURCE, app_id: row.app_id.toString()});
			refreshesQueued++;
		}
		this.logger.info({source: SOURCE, refreshesQueued}, 'Queued game icon refreshes');
		return {refreshesQueued};
	}

	/**
	 * The daily sweep (plan Decision 3, amended 2026-11-28: refreshes moved to the hourly `refreshDue`), on one
	 * partition read:
	 * - clears `retired_*` and `retired_cover_*` 7 days after retirement and queues the blob's deletion unless a row
	 *   still uses it;
	 * - clears a `cover_hash` left on a row that is not `ok` (only an older API's block leaves one) and queues
	 *   that blob's deletion, which the queue checks again when it runs;
	 * - queues the blob candidates (discarded uploads, displaced retired blobs) once they are 7 days old;
	 * - deletes `none` and `failed` rows nobody has played for `GAME_ICON_UNUSED_ROW_KEEP_MS`.
	 */
	async sweep(): Promise<{retiredDeleted: number; unusedDeleted: number}> {
		const now = this.clock();
		const rows = await this.repository.list(SOURCE);
		const inUse = gameIconHashesInUse(rows, now);
		const queued = new Set<string>();
		let retiredDeleted = 0;
		let unusedDeleted = 0;

		const collect = async (hash: string): Promise<void> => {
			if (inUse.has(hash) || queued.has(hash)) return;
			await this.queueBlobDeletion(hash, 'game_icon_retired');
			queued.add(hash);
			retiredDeleted++;
		};

		for (const row of rows) {
			if (row.retired_hash && this.retiredDue(row, now)) {
				const hash = row.retired_hash;
				const cleared = await this.underLockIfFree(Number(row.app_id), async (lease) => {
					const current = await this.repository.get(SOURCE, row.app_id);
					if (!current || current.retired_hash !== hash || !this.retiredDue(current, now)) return false;
					if (!(await lease.stillHeld())) return false;
					await this.repository.upsert({...current, retired_hash: null, retired_at: null});
					this.lru.forget(SOURCE, row.app_id);
					return true;
				});
				if (cleared) await collect(hash);
			}
			if (row.retired_cover_hash && this.retiredCoverDue(row, now)) {
				const hash = row.retired_cover_hash;
				const cleared = await this.underLockIfFree(Number(row.app_id), async (lease) => {
					const current = await this.repository.get(SOURCE, row.app_id);
					if (!current || current.retired_cover_hash !== hash || !this.retiredCoverDue(current, now)) return false;
					if (!(await lease.stillHeld())) return false;
					await this.repository.upsert({...current, retired_cover_hash: null, retired_cover_at: null});
					this.lru.forget(SOURCE, row.app_id);
					return true;
				});
				if (cleared) await collect(hash);
			}
			if (row.state !== 'ok' && row.cover_hash) {
				const hash = row.cover_hash;
				const cleared = await this.underLockIfFree(Number(row.app_id), async (lease) => {
					const current = await this.repository.get(SOURCE, row.app_id);
					if (!current || current.state === 'ok' || current.cover_hash !== hash) return false;
					if (!(await lease.stillHeld())) return false;
					await this.repository.upsert({...current, cover_hash: null});
					this.lru.forget(SOURCE, row.app_id);
					return true;
				});
				// Straight to the queue: `inUse` still counts this row's cover, and the queue checks the table again.
				if (cleared && !queued.has(hash)) {
					await this.queueBlobDeletion(hash, 'game_icon_blocked');
					queued.add(hash);
					retiredDeleted++;
				}
			}
			if ((row.state === 'none' || row.state === 'failed') && this.unused(row, now)) {
				const deleted = await this.underLockIfFree(Number(row.app_id), async (lease) => {
					const current = await this.repository.get(SOURCE, row.app_id);
					if (!current || (current.state !== 'none' && current.state !== 'failed') || !this.unused(current, now)) {
						return false;
					}
					if (!(await lease.stillHeld())) return false;
					await this.repository.delete(SOURCE, row.app_id);
					this.lru.forget(SOURCE, row.app_id);
					return true;
				});
				if (deleted) unusedDeleted++;
			}
		}

		const candidates = await this.kv.zrangebyscore(BLOB_CANDIDATES_KEY, '-inf', now - GAME_ICON_RETIRED_KEEP_MS);
		for (const hash of candidates) {
			await collect(hash);
			await this.kv.zrem(BLOB_CANDIDATES_KEY, hash);
		}

		this.logger.info({source: SOURCE, rows: rows.length, retiredDeleted, unusedDeleted}, 'Swept game icons');
		return {retiredDeleted, unusedDeleted};
	}

	/** Settles when every validation miss this process started has finished. For tests and shutdown. */
	async whenIdle(): Promise<void> {
		while (this.flights.size > 0 || this.coverTasks.size > 0) {
			await Promise.allSettled([...this.flights.values(), ...this.coverTasks]);
		}
	}

	/** A cover fetch that outlives the validation that started it: never rejects, and `whenIdle` waits for it. */
	private trackCover(task: Promise<unknown>): void {
		const tracked = task
			.catch((error: unknown) => this.logger.warn({source: SOURCE, error}, 'Game cover fetch failed'))
			.finally(() => this.coverTasks.delete(tracked));
		this.coverTasks.add(tracked);
	}

	private async withAppLock<T>(appId: number, body: (lease: LockLease) => Promise<T>): Promise<T> {
		const lease = await LockLease.acquireWaiting(this.kv, lockKey(appId), BLOCK_LOCK_WAIT_MS, this.clock);
		if (!lease) throw new GameIconBusyError();
		try {
			return await body(lease);
		} finally {
			await lease.release();
		}
	}

	/** Runs `body` under the app's lock if it is free now; a busy app is left for the next sweep. */
	private async underLockIfFree(appId: number, body: (lease: LockLease) => Promise<boolean>): Promise<boolean> {
		const lease = await LockLease.acquire(this.kv, lockKey(appId));
		if (!lease) return false;
		try {
			return await body(lease);
		} finally {
			await lease.release();
		}
	}

	private retiredDue(row: GameIconRow, now: number): boolean {
		return !!row.retired_at && row.retired_at.getTime() + GAME_ICON_RETIRED_KEEP_MS <= now;
	}

	private retiredCoverDue(row: GameIconRow, now: number): boolean {
		return !!row.retired_cover_at && row.retired_cover_at.getTime() + GAME_ICON_RETIRED_KEEP_MS <= now;
	}

	private unused(row: GameIconRow, now: number): boolean {
		return !!row.checked_at && row.checked_at.getTime() + GAME_ICON_UNUSED_ROW_KEEP_MS <= now;
	}

	/** `deadline`: when the validation asking gives up (its budget's end, on `this.clock`). */
	private async resolve(userId: UserID, appId: number, deadline: number): Promise<GameIconRef | null> {
		const row = await this.readRow(appId);
		if (row) return this.answerFromRow(userId, row);
		if (!this.fetchingAllowed()) return null;
		const running = this.flights.get(appId);
		if (running) return refOf(await running);
		// Read-only, before any lock: an over-budget user's unknown ids cost one table read and one KV read.
		if (!(await this.budget.peekUserFetch(userId))) return null;
		let flight = this.flights.get(appId);
		if (!flight) {
			flight = this.missFlight(userId, appId, deadline);
			this.trackFlight(appId, flight);
		}
		return refOf(await flight);
	}

	private trackFlight(appId: number, flight: Promise<GameIconRow | null>): void {
		this.flights.set(appId, flight);
		const forget = () => {
			if (this.flights.get(appId) === flight) this.flights.delete(appId);
		};
		const timer = setTimeout(forget, FLIGHT_MAX_MS);
		timer.unref?.();
		void flight.finally(() => {
			clearTimeout(timer);
			forget();
		});
	}

	/**
	 * One miss: the lock, the user's budget, the fetch. Answers only a row that was really written, with its cover
	 * when that is written quickly (`coverIfQuick`). Never rejects.
	 */
	private async missFlight(userId: UserID, appId: number, deadline: number): Promise<GameIconRow | null> {
		try {
			const lease = await LockLease.acquire(this.kv, lockKey(appId));
			if (!lease) return await this.waitForRow(appId);
			let release = true;
			try {
				// Another process may have written the row since this one read the miss.
				const existing = await this.repository.get(SOURCE, BigInt(appId));
				if (existing) {
					this.lru.set(SOURCE, existing.app_id, existing);
					return existing;
				}
				// The user's budget is taken only for a fetch that will really start, so cached ids never count.
				if (!(await this.budget.takeUserFetch(userId))) return null;
				const {first, final, coverPending} = await this.fetchAndWrite(appId, null, lease, 'first_fetch');
				// The cover goes on under the same lease, which is released when it ends (never later for the wait
				// below, which only watches it).
				release = false;
				this.trackCover(final.finally(() => lease.release()));
				return coverPending ? await this.coverIfQuick(first, final, deadline) : first;
			} finally {
				if (release) await lease.release();
			}
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon fetch failed');
			return null;
		}
	}

	/**
	 * The answer of a validation whose fetch has written the icon row `first` and goes on to its cover (`final`):
	 * that cover's row if it is written within `GAME_COVER_VALIDATION_WAIT_MS` and before the validation's
	 * `deadline` (less `COVER_WAIT_BUDGET_MARGIN_MS`), otherwise `first` as it is. The wait ends as soon as the cover
	 * attempt does (stored, refused, failed or discarded). Anything but the same `ok` icon with a cover answers
	 * `first`, so the icon is never lost to the cover: a lost lock, a block, an error all answer the icon.
	 */
	private async coverIfQuick(
		first: GameIconRow | null,
		final: Promise<GameIconRow | null>,
		deadline: number,
	): Promise<GameIconRow | null> {
		if (first?.state !== 'ok') return first;
		const waitMs = Math.min(GAME_COVER_VALIDATION_WAIT_MS, deadline - COVER_WAIT_BUDGET_MARGIN_MS - this.clock());
		if (waitMs <= 0) return first;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), waitMs);
		});
		try {
			const written = await Promise.race([final.catch(() => null), timeout]);
			const withCover = written?.state === 'ok' && written.hash === first.hash && !!written.cover_hash;
			return withCover ? written : first;
		} finally {
			clearTimeout(timer);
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

	/**
	 * The LRU, then the table. Only rows are cached: a miss is not, so unknown ids (an over-budget client's
	 * flood included) never push real rows out of the LRU.
	 */
	private async readRow(appId: number): Promise<GameIconRow | null> {
		const id = BigInt(appId);
		const cached = this.lru.get(SOURCE, id);
		if (cached) return cached;
		const row = await this.repository.get(SOURCE, id);
		if (row) this.lru.set(SOURCE, id, row);
		return row;
	}

	/**
	 * A due row is refreshed in the worker. A due `ok` row is queued whoever plays it. A due `none` or `failed` row
	 * is queued only if the player's own fetch budget allows one (taken here, in this process: the job carries no
	 * user id), so an account cycling games it played long ago cannot make Steam requests past its hourly budget.
	 */
	private async answerFromRow(userId: UserID, row: GameIconRow): Promise<GameIconRef | null> {
		if (row.state !== 'blocked' && this.isDue(row)) {
			await this.queueRefresh(Number(row.app_id), row.state === 'ok' ? null : userId);
		}
		return refOf(row);
	}

	private isDue(row: GameIconRow): boolean {
		if (row.state === 'blocked') return false;
		return !row.next_check_at || row.next_check_at.getTime() <= this.clock();
	}

	/**
	 * Queues a refresh, at most once per app and process within `REFRESH_QUEUE_DEDUP_MS`. With `chargeTo`, the
	 * user's fetch budget is taken first and nothing is queued when it is spent (a refused take counts nothing).
	 * The job itself is queued in the background; a failure to enqueue is logged and the next validation retries.
	 */
	private async queueRefresh(appId: number, chargeTo: UserID | null): Promise<void> {
		if (!this.fetchingAllowed()) return;
		const now = this.clock();
		const last = this.refreshQueuedAt.get(appId);
		if (last !== undefined && now - last < REFRESH_QUEUE_DEDUP_MS) return;
		if (this.refreshQueuedAt.size >= GAME_ICON_LRU_MAX) this.refreshQueuedAt.clear();
		this.refreshQueuedAt.set(appId, now);
		if (chargeTo !== null && !(await this.budget.takeUserFetch(chargeTo))) {
			// Someone else playing the game may still queue it.
			if (this.refreshQueuedAt.get(appId) === now) this.refreshQueuedAt.delete(appId);
			return;
		}
		this.worker.addJob(REFRESH_GAME_ICON_TASK, {source: SOURCE, app_id: String(appId)}).catch((error: unknown) => {
			this.refreshQueuedAt.delete(appId);
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Could not queue a game icon refresh');
		});
	}

	/** Asks Steam under `lease` and writes the outcome; `null` when it was discarded (the lock was lost). */
	private async fetchAndWrite(
		appId: number,
		previous: GameIconRow | null,
		lease: LockLease,
		purpose: SteamRequestPurpose,
	): Promise<WrittenFetch> {
		const started = this.clock();
		const outcome = await this.fetch(appId, previous, purpose);
		const first = await this.write(appId, outcome, lease);
		this.logger.info(
			{
				source: SOURCE,
				app_id: appId,
				state: first?.state ?? 'discarded',
				cover: !!first?.cover_hash,
				duration_ms: this.clock() - started,
			},
			'Fetched game icon',
		);
		const pending = outcome.pendingCover;
		// Only an outcome really written (not discarded for a lost lock, not refused by a block) goes on to its cover.
		if (!pending || first !== outcome.row) {
			return {first, final: Promise.resolve(first), coverPending: false};
		}
		return {first, final: this.coverPhase(appId, first, pending.libraryCapsule, purpose, lease), coverPending: true};
	}

	/**
	 * The second write of a fetch: the cover, fetched after the icon row is written (so a validation waits for it
	 * only briefly, `coverIfQuick`, and never loses the icon to it), under the same lease, and written over that row like any outcome (a lost lock or a block discards it).
	 */
	private async coverPhase(
		appId: number,
		written: GameIconRow,
		libraryCapsule: string,
		purpose: SteamRequestPurpose,
		lease: LockLease,
	): Promise<GameIconRow | null> {
		const cover = await this.fetchCoverSource(appId, written, libraryCapsule, purpose);
		const nextCheck = written.next_check_at?.getTime() ?? this.clock() + GAME_ICON_OK_RECHECK_MS;
		const next: GameIconRow = {
			...written,
			cover_hash: cover.coverHash,
			steam_cover: cover.steamCover,
			next_check_at: new Date(
				cover.retryInMs === null ? nextCheck : Math.min(nextCheck, this.clock() + cover.retryInMs),
			),
		};
		const outcome = this.withRetirement(written, next, cover.uploadedHash ? [cover.uploadedHash] : []);
		const final = await this.write(appId, outcome, lease);
		this.logger.info({source: SOURCE, app_id: appId, cover: !!final?.cover_hash}, 'Fetched game cover');
		return final;
	}

	private async fetch(
		appId: number,
		previous: GameIconRow | null,
		purpose: SteamRequestPurpose,
	): Promise<FetchOutcome> {
		const plain = (row: GameIconRow): FetchOutcome => ({row, uploadedHashes: [], displaced: []});
		if (!(await this.budget.takeSteamRequest(purpose))) return plain(this.budgetEmptyRow(appId, previous));

		let lookup: SteamLookup;
		try {
			lookup = await this.fetcher.lookup(appId);
		} catch (error) {
			// `GameIconUrlRefused` (a bug, never a Steam answer) and anything unexpected are a retried failure.
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon lookup threw');
			lookup = {kind: 'failed', reason: 'transport'};
		}
		if (lookup.kind === 'failed') return plain(this.failedRow(appId, previous));
		if (lookup.kind === 'none') return this.withRetirement(previous, this.noneRow(appId, previous), []);

		const {communityIcon, libraryCapsule} = lookup;
		let iconHash: string;
		let uploadedIcon: string | null = null;
		if (
			previous?.state === 'ok' &&
			previous.hash &&
			previous.steam_icon === communityIcon &&
			(await this.blobPresent(previous.hash))
		) {
			// Steam's icon is unchanged and its blob is stored: no image request.
			iconHash = previous.hash;
		} else {
			if (!(await this.takeImageBudget(purpose))) return plain(this.budgetEmptyRow(appId, previous));
			const stored = await this.fetchIcon(appId, communityIcon);
			if (!stored) return plain(this.failedRow(appId, previous));
			iconHash = stored;
			uploadedIcon = previous?.hash === stored ? null : stored;
		}

		const plan = await this.planCover(previous, libraryCapsule);
		const outcome = this.withRetirement(
			previous,
			this.okRow(appId, previous, iconHash, communityIcon, plan.now),
			uploadedIcon ? [uploadedIcon] : [],
		);
		return plan.fetch && libraryCapsule !== null ? {...outcome, pendingCover: {libraryCapsule}} : outcome;
	}

	/** The icon image, re-encoded and stored: its hash, or `null` for a failed fetch (logged here). */
	private async fetchIcon(appId: number, communityIcon: string): Promise<string | null> {
		let image: SteamImage;
		try {
			image = await this.fetcher.fetchImage(appId, communityIcon);
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon image fetch threw');
			image = {kind: 'failed', reason: 'transport'};
		}
		if (image.kind === 'failed') return null;

		let encoded: EncodedGameIcon;
		try {
			encoded = await this.encode(image.bytes);
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game icon could not be re-encoded');
			return null;
		}
		return (await this.store(appId, encoded, 'Game icon could not be stored')) ? encoded.hash : null;
	}

	private async store(appId: number, encoded: EncodedGameIcon, failure: string): Promise<boolean> {
		try {
			await this.storage.uploadObject({
				bucket: Config.s3.buckets.cdn,
				key: gameIconStorageKey(encoded.hash),
				body: encoded.webp,
				contentType: 'image/webp',
			});
			return true;
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, failure);
			return false;
		}
	}

	/**
	 * The cover columns written with the icon, without any cover request, and whether a cover request follows (after
	 * that write: `coverPhase`). Never fails the icon: whatever happens, the row is `ok` with or without a cover.
	 *
	 * - No usable `library_capsule` (none, or not `STEAM_LIBRARY_CAPSULE_PATTERN`): no cover, nothing to fetch.
	 * - The same file name as before and its blob stored, or refused before: kept as it is, nothing to fetch.
	 * - The same file name but its blob gone: written without a cover (never a hash whose blob is known missing),
	 *   then fetched.
	 * - Another file name: the old cover stays until the new one is stored, then fetched.
	 */
	private async planCover(
		previous: GameIconRow | null,
		libraryCapsule: string | null,
	): Promise<{now: CoverOutcome; fetch: boolean}> {
		const none: CoverOutcome = {coverHash: null, steamCover: null, uploadedHash: null, retryInMs: null};
		if (libraryCapsule === null) return {now: none, fetch: false};
		const before = previous?.state === 'ok' ? previous : null;
		if (before?.steam_cover === libraryCapsule) {
			if (!before.cover_hash) return {now: {...none, steamCover: libraryCapsule}, fetch: false};
			if (await this.blobPresent(before.cover_hash)) {
				return {now: {...none, coverHash: before.cover_hash, steamCover: libraryCapsule}, fetch: false};
			}
			return {now: none, fetch: true};
		}
		return {
			now: {...none, coverHash: before?.cover_hash ?? null, steamCover: before?.steam_cover ?? null},
			fetch: true,
		};
	}

	/**
	 * One cover request for `libraryCapsule`, charged like an icon request to `purpose`, over the row `written` with
	 * the icon. A refused source (not a JPEG of an accepted size, too large, NSFW) or one that cannot be re-encoded
	 * is final for that file name: no cover until Steam names another. An empty budget, a transport error (a refused
	 * redirect and a 404 included) or a storage error keeps what `written` has and asks again soon (`retryInMs`).
	 */
	private async fetchCoverSource(
		appId: number,
		written: GameIconRow,
		libraryCapsule: string,
		purpose: SteamRequestPurpose,
	): Promise<CoverOutcome> {
		const kept = (retryInMs: number | null): CoverOutcome => ({
			coverHash: written.cover_hash,
			steamCover: written.steam_cover,
			uploadedHash: null,
			retryInMs,
		});
		const refused: CoverOutcome = {coverHash: null, steamCover: libraryCapsule, uploadedHash: null, retryInMs: null};
		if (!(await this.budget.takeSteamRequest(purpose))) return kept(GAME_ICON_BUDGET_EMPTY_RETRY_MS);

		let source: SteamCover;
		try {
			source = await this.fetcher.fetchCover(appId, libraryCapsule);
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game cover fetch threw');
			source = {kind: 'failed', reason: 'transport'};
		}
		if (source.kind === 'failed') {
			this.logger.info({source: SOURCE, app_id: appId, reason: source.reason}, 'Game cover not stored');
			return source.reason === 'transport' ? kept(GAME_COVER_RETRY_MS) : refused;
		}
		let encoded: EncodedGameIcon;
		try {
			encoded = await this.encodeCover(source.bytes);
		} catch (error) {
			this.logger.warn({source: SOURCE, app_id: appId, error}, 'Game cover could not be re-encoded');
			return refused;
		}
		if (!(await this.store(appId, encoded, 'Game cover could not be stored'))) return kept(GAME_COVER_RETRY_MS);
		return {
			coverHash: encoded.hash,
			steamCover: libraryCapsule,
			uploadedHash: written.cover_hash === encoded.hash ? null : encoded.hash,
			retryInMs: null,
		};
	}

	/** Whether a stored icon's blob exists. A storage error counts as present: no Steam request over a blip. */
	private async blobPresent(hash: string): Promise<boolean> {
		try {
			return (await this.storage.getObjectMetadata(Config.s3.buckets.cdn, gameIconStorageKey(hash))) !== null;
		} catch {
			return true;
		}
	}

	/** Charges the image fetch to the instance budget; see `STEAM_REQUESTS_PER_IMAGE_FETCH`. */
	private async takeImageBudget(purpose: SteamRequestPurpose): Promise<boolean> {
		for (let i = 0; i < STEAM_REQUESTS_PER_IMAGE_FETCH; i++) {
			if (!(await this.budget.takeSteamRequest(purpose))) return false;
		}
		return true;
	}

	/**
	 * Moves the previous row's icon blob to `retired_*`, and its cover blob to `retired_cover_*`, when the new row no
	 * longer serves it. A blob already retired (and not being served again) is displaced: it keeps its own 7 days,
	 * then the sweep collects it.
	 */
	private withRetirement(previous: GameIconRow | null, next: GameIconRow, uploadedHashes: Array<string>): FetchOutcome {
		const now = this.clock();
		const displaced: FetchOutcome['displaced'] = [];
		let row = next;
		const oldHash = previous?.hash ?? null;
		if (oldHash && oldHash !== next.hash) {
			const priorRetired = previous?.retired_hash ?? null;
			if (priorRetired && priorRetired !== oldHash && priorRetired !== next.hash) {
				displaced.push({hash: priorRetired, retiredAt: previous?.retired_at?.getTime() ?? now});
			}
			row = {...row, retired_hash: oldHash, retired_at: new Date(now)};
		}
		const oldCover = previous?.cover_hash ?? null;
		if (oldCover && oldCover !== next.cover_hash) {
			const priorRetired = previous?.retired_cover_hash ?? null;
			if (priorRetired && priorRetired !== oldCover && priorRetired !== next.cover_hash) {
				displaced.push({hash: priorRetired, retiredAt: previous?.retired_cover_at?.getTime() ?? now});
			}
			row = {...row, retired_cover_hash: oldCover, retired_cover_at: new Date(now)};
		}
		return {row, uploadedHashes, displaced};
	}

	/**
	 * Writes a fetch's outcome under the lock: the lock is confirmed first, then the row re-read, so neither a
	 * holder that lost the lock nor one that finds the row `blocked` writes anything. A discarded upload becomes
	 * a blob candidate. `null` when discarded for a lost lock.
	 */
	private async write(appId: number, outcome: FetchOutcome, lease: LockLease): Promise<GameIconRow | null> {
		if (!(await lease.stillHeld())) {
			this.logger.warn({source: SOURCE, app_id: appId}, 'Game icon lock lost; result discarded');
			for (const hash of outcome.uploadedHashes) await this.addBlobCandidate(hash, this.clock());
			return null;
		}
		const current = await this.repository.get(SOURCE, BigInt(appId));
		if (current?.state === 'blocked') {
			for (const hash of outcome.uploadedHashes) await this.addBlobCandidate(hash, this.clock());
			this.lru.forget(SOURCE, current.app_id);
			return current;
		}
		await this.repository.upsert(outcome.row);
		this.lru.set(SOURCE, outcome.row.app_id, outcome.row);
		for (const displaced of outcome.displaced) {
			if (displaced.retiredAt + GAME_ICON_RETIRED_KEEP_MS <= this.clock()) {
				await this.queueBlobDeletion(displaced.hash, 'game_icon_retired');
			} else {
				await this.addBlobCandidate(displaced.hash, displaced.retiredAt);
			}
		}
		return outcome.row;
	}

	/** Remembers a blob that may have no row any more; the sweep queues it 7 days after `since` if still unused. */
	private async addBlobCandidate(hash: string, since: number): Promise<void> {
		await this.kv.zadd(BLOB_CANDIDATES_KEY, since, hash).catch((error: unknown) => {
			this.logger.warn({source: SOURCE, error}, 'Could not record a game icon blob candidate');
		});
	}

	/** Queues a blob's deletion; the queue keeps it if a row uses it when the deletion runs. */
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
			cover_hash: null,
			steam_cover: null,
			retired_cover_hash: previous?.retired_cover_hash ?? null,
			retired_cover_at: previous?.retired_cover_at ?? null,
		};
	}

	private okRow(
		appId: number,
		previous: GameIconRow | null,
		hash: string,
		communityIcon: string,
		cover: CoverOutcome,
	): GameIconRow {
		const recheckMs = Math.min(GAME_ICON_OK_RECHECK_MS, cover.retryInMs ?? GAME_ICON_OK_RECHECK_MS);
		return {
			...this.baseRow(appId, previous),
			state: 'ok',
			hash,
			steam_icon: communityIcon,
			next_check_at: new Date(this.clock() + recheckMs),
			cover_hash: cover.coverHash,
			steam_cover: cover.steamCover,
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
	 * A transport error, 5xx, bad answer or bad image: retried after 1 h, doubling to 24 h. An `ok` row keeps
	 * serving its icon meanwhile (a transient Steam error is no reason to take a working icon away).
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
