// SPDX-License-Identifier: AGPL-3.0-or-later

import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {NameplateByIdRow} from '@app/api/database/types/CosmeticsTypes';
import {
	PERSONAL_NAMEPLATE_CACHE_MAX,
	PERSONAL_NAMEPLATE_CACHE_TTL_MS,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';

/**
 * The per-process cache of personal banners' by-id rows (personal banners spec section 5.5), read when member
 * payloads are built and primed by the writers of this process. At most `PERSONAL_NAMEPLATE_CACHE_MAX` entries
 * (least recently used evicted first), each held `PERSONAL_NAMEPLATE_CACHE_TTL_MS` from when it was set. A cached
 * `null` means "no personal row": a missing id, or a community or instance banner's id, which this cache never
 * answers with. Another process may serve a row for up to the TTL after it changed, which is why a replace's member
 * updates are sent again once `PERSONAL_NAMEPLATE_SETTLE_MS` has passed.
 *
 * Rows are held as frozen copies: a caller that changes the object it primed, or the one it was served, changes
 * nothing that another caller sees.
 *
 * Lookups not in the cache are read together: every id asked for in one turn of the event loop (the members of a
 * READY or a member list, mapped concurrently) goes into one `getManyById` read.
 */

interface Entry {
	row: NameplateByIdRow | null;
	expiresAt: number;
}

interface Waiter {
	resolve: (row: NameplateByIdRow | null) => void;
	reject: (error: unknown) => void;
}

/**
 * One id's share of a batch. `stale` is set when the id is primed or forgotten after its read started: the read
 * still answers its waiters, but is not cached over the newer state.
 */
interface Pending {
	waiters: Array<Waiter>;
	stale: boolean;
}

const repository = new NameplateRepository();
const entries = new Map<string, Entry>();
/** Ids asked for whose read has not answered yet, including those of the batch still being collected. */
const inFlight = new Map<string, {read: Promise<NameplateByIdRow | null>; pending: Pending}>();
/** The batch of this turn, read when the turn ends; its reads have not started. */
let collecting: Map<string, Pending> | null = null;
let clock: () => number = Date.now;

function cacheKey(id: bigint): string {
	return id.toString();
}

function personalOnly(row: NameplateByIdRow | undefined): NameplateByIdRow | null {
	if (!row || row.guild_id !== PERSONAL_SCOPE || row.owner_id == null) return null;
	return row;
}

function cached(key: string): Entry | undefined {
	const entry = entries.get(key);
	if (!entry) return undefined;
	if (clock() >= entry.expiresAt) {
		entries.delete(key);
		return undefined;
	}
	// Map order is recency order: move a hit to the end.
	entries.delete(key);
	entries.set(key, entry);
	return entry;
}

/** A frozen copy of the row (the row itself when it is one already): what the cache holds and serves. */
function frozenCopy(row: NameplateByIdRow | null): NameplateByIdRow | null {
	if (!row || Object.isFrozen(row)) return row;
	return Object.freeze({...row});
}

function store(key: string, row: NameplateByIdRow | null): void {
	entries.delete(key);
	entries.set(key, {row: frozenCopy(row), expiresAt: clock() + PERSONAL_NAMEPLATE_CACHE_TTL_MS});
	while (entries.size > PERSONAL_NAMEPLATE_CACHE_MAX) {
		const oldest = entries.keys().next();
		if (oldest.done) break;
		entries.delete(oldest.value);
	}
}

/** A prime or forget: a read of the id that already started may predate it, so it is not cached. */
function invalidateStartedRead(key: string): void {
	const reading = inFlight.get(key);
	if (!reading) return;
	// A read still being collected starts after this change, so it sees it and may be cached.
	if (collecting?.get(key) === reading.pending) return;
	reading.pending.stale = true;
	inFlight.delete(key);
}

function settle(key: string, pending: Pending): void {
	if (inFlight.get(key)?.pending === pending) inFlight.delete(key);
}

async function flush(batch: Map<string, Pending>): Promise<void> {
	let byKey: Map<string, NameplateByIdRow>;
	try {
		const rows = await repository.getManyById([...batch.keys()].map((key) => BigInt(key)));
		byKey = new Map(rows.map((row) => [cacheKey(row.nameplate_id), row]));
	} catch (error) {
		for (const [key, pending] of batch) {
			settle(key, pending);
			for (const waiter of pending.waiters) waiter.reject(error);
		}
		return;
	}
	for (const [key, pending] of batch) {
		const row = frozenCopy(personalOnly(byKey.get(key)));
		if (!pending.stale) store(key, row);
		settle(key, pending);
		for (const waiter of pending.waiters) waiter.resolve(row);
	}
}

function enqueue(key: string, pending: Pending): void {
	if (!collecting) {
		const batch = new Map<string, Pending>();
		collecting = batch;
		setImmediate(() => {
			collecting = null;
			void flush(batch);
		});
	}
	collecting.set(key, pending);
}

/**
 * The personal banner's by-id row, or null when the id has no personal row. From the cache when it holds the id;
 * otherwise read with the other ids asked for in this turn. Rejects when the read fails (nothing is cached then).
 */
export function getPersonalById(id: bigint): Promise<NameplateByIdRow | null> {
	const key = cacheKey(id);
	const entry = cached(key);
	if (entry) return Promise.resolve(entry.row);
	const reading = inFlight.get(key);
	if (reading) return reading.read;
	const pending: Pending = {waiters: [], stale: false};
	const read = new Promise<NameplateByIdRow | null>((resolve, reject) => {
		pending.waiters.push({resolve, reject});
	});
	// Every caller sharing `read` handles its rejection; this only keeps an unobserved copy from being reported.
	read.catch(() => {});
	inFlight.set(key, {read, pending});
	enqueue(key, pending);
	return read;
}

/** Caches a row this process just wrote, replacing what is cached for its id. Ignores a non-personal row. */
export function primePersonalById(row: NameplateByIdRow): void {
	const key = cacheKey(row.nameplate_id);
	invalidateStartedRead(key);
	const personal = personalOnly(row);
	if (personal) store(key, personal);
	else entries.delete(key);
}

/** Drops the id from the cache at once; the next lookup reads it. */
export function forgetPersonalById(id: bigint): void {
	const key = cacheKey(id);
	invalidateStartedRead(key);
	entries.delete(key);
}

export function clearPersonalNameplateCacheForTesting(): void {
	entries.clear();
	for (const {pending} of inFlight.values()) pending.stale = true;
	if (collecting) for (const pending of collecting.values()) pending.stale = true;
	collecting = null;
	inFlight.clear();
}

/** Replaces the cache's clock (`null` restores `Date.now`). */
export function setPersonalNameplateCacheClockForTesting(next: (() => number) | null): void {
	clock = next ?? Date.now;
}

/** Entries held, expired ones included until they are read or evicted. */
export function personalNameplateCacheSizeForTesting(): number {
	return entries.size;
}
