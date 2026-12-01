// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Resolves the community tag a user wears into the `tag` of their user object (community tags,
 * charles/fluxer-native#1530). Two per-process caches, each with a short TTL and least-recently-used eviction:
 * - by user id: the community whose tag the user wears (`user_guild_tags`), or none;
 * - by community id: its tag (text and badge) from its `guilds` row, or none.
 *
 * A batch of users costs at most one key read per table for what is not cached (one `IN (...)` per 100 ids), and
 * each user is then two map lookups. Nothing is copied per user: the text and badge are the community's current tag,
 * so an edit reaches every wearer once the caches expire, and at once in the process that made it (it forgets the
 * community). Reads that started before a forget or a prime are not cached over it.
 */

import type {GuildID, UserID} from '@app/api/BrandedTypes';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {guildTagsAvailable} from '@app/api/guild_tag/GuildTagAvailability';
import {tagVisibleToOthers} from '@app/api/guild_tag/GuildTagEligibility';
import {mapUserGuildTag} from '@app/api/guild_tag/GuildTagMappers';
import {GuildTagRepository} from '@app/api/guild_tag/GuildTagRepository';
import {Logger} from '@app/api/Logger';
import type {GuildTagRecord} from '@app/api/models/Guild';
import type {User} from '@app/api/models/User';
import {isHiddenPartial} from '@app/api/user/ProfileVisibility';
import {
	GUILD_TAG_CACHE_MAX,
	GUILD_TAG_CACHE_TTL_MS,
	GUILD_TAG_WORN_CACHE_MAX,
} from '@fluxer/constants/src/GuildTagConstants';
import {DELETED_USER_USERNAME} from '@fluxer/constants/src/UserConstants';
import type {UserGuildTagResponse} from '@fluxer/schema/src/domains/guild/GuildTagSchemas';
import type {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';

let clock: () => number = Date.now;

/**
 * A per-process cache with a TTL and least-recently-used eviction, whose misses are read in batches. Reads of a key
 * already in flight are shared; a prime or forget during a read marks that read stale, so its answer is handed to its
 * callers but never cached over the newer state. Nothing is kept per key beyond its entry and its read in flight.
 */
export class TtlCache<V> {
	private readonly entries = new Map<string, {value: V; expiresAt: number}>();
	private readonly inFlight = new Map<string, {read: Promise<V>; stale: boolean}>();

	constructor(
		private readonly max: number,
		private readonly ttlMs: number,
	) {}

	peek(key: string): {value: V} | undefined {
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		if (clock() >= entry.expiresAt) {
			this.entries.delete(key);
			return undefined;
		}
		this.entries.delete(key);
		this.entries.set(key, entry);
		return {value: entry.value};
	}

	set(key: string, value: V): void {
		this.entries.delete(key);
		this.entries.set(key, {value, expiresAt: clock() + this.ttlMs});
		while (this.entries.size > this.max) {
			const oldest = this.entries.keys().next();
			if (oldest.done) break;
			this.entries.delete(oldest.value);
		}
	}

	prime(key: string, value: V): void {
		this.markStale(key);
		this.set(key, value);
	}

	forget(key: string): void {
		this.markStale(key);
		this.entries.delete(key);
	}

	clear(): void {
		this.entries.clear();
		this.inFlight.clear();
	}

	/** How many keys this cache keeps anything for (tests: nothing grows for the life of the process). */
	trackedKeys(): number {
		return new Set([...this.entries.keys(), ...this.inFlight.keys()]).size;
	}

	/**
	 * The values of `keys`: cached ones at once, the others read together with `load` (keys already being read by
	 * another caller share that read). `load` answers a value for every key it is given. Rejects when a read it needs
	 * fails; a failure is never cached, and never left as an unhandled rejection for another caller.
	 */
	async getMany(
		keys: Iterable<string>,
		load: (keys: Array<string>) => Promise<Map<string, V>>,
	): Promise<Map<string, V>> {
		const result = new Map<string, V>();
		const shared: Array<Promise<void>> = [];
		const missing: Array<string> = [];
		for (const key of new Set(keys)) {
			const hit = this.peek(key);
			if (hit) {
				result.set(key, hit.value);
				continue;
			}
			const pending = this.inFlight.get(key);
			if (pending) {
				shared.push(pending.read.then((value) => void result.set(key, value)));
				continue;
			}
			missing.push(key);
		}
		// Settled handlers attached at once: a shared read that fails is never an unhandled rejection, whatever happens
		// to this caller's own read.
		const sharedDone = Promise.allSettled(shared);
		if (missing.length > 0) {
			const read = load(missing);
			const mine = new Map<string, {read: Promise<V>; stale: boolean}>();
			for (const key of missing) {
				const one = read.then((values) => values.get(key) as V);
				// Its failure is answered to this caller below, and to sharers through their settled handlers.
				one.catch(() => {});
				const entry = {read: one, stale: false};
				mine.set(key, entry);
				this.inFlight.set(key, entry);
			}
			try {
				const values = await read;
				for (const key of missing) {
					const value = values.get(key) as V;
					result.set(key, value);
					if (!mine.get(key)!.stale) this.set(key, value);
				}
			} finally {
				// Only this caller's own reads: a newer read of the same key (after a forget) stays shared.
				for (const key of missing) {
					if (this.inFlight.get(key) === mine.get(key)) this.inFlight.delete(key);
				}
			}
		}
		for (const outcome of await sharedDone) {
			if (outcome.status === 'rejected') throw outcome.reason;
		}
		return result;
	}

	/** A prime or forget: a read of the key in flight is not cached, and is no longer shared. */
	private markStale(key: string): void {
		const reading = this.inFlight.get(key);
		if (!reading) return;
		reading.stale = true;
		this.inFlight.delete(key);
	}
}

/**
 * The community a user wears, with the generation of its tag they put on, and whether others may see it (not while
 * their profile is hidden or restricted: `tagVisibleToOthers`).
 */
interface Worn {
	guildId: GuildID;
	generation: bigint;
	visible: boolean;
}

const repository = new GuildTagRepository();
const wornByUser = new TtlCache<Worn | null>(GUILD_TAG_WORN_CACHE_MAX, GUILD_TAG_CACHE_TTL_MS);
const tagByGuild = new TtlCache<GuildTagRecord | null>(GUILD_TAG_CACHE_MAX, GUILD_TAG_CACHE_TTL_MS);

/** The choices of these users, with whether others may see each (one batched user read, for the wearers only). */
async function loadWorn(keys: Array<string>): Promise<Map<string, Worn | null>> {
	const rows = await repository.getManyWorn(keys.map((key) => createUserID(BigInt(key))));
	const values = new Map<string, Worn | null>(keys.map((key) => [key, null]));
	if (rows.length === 0) return values;
	const {getUserRepository} = await import('@app/api/middleware/ServiceSingletons');
	const users = await getUserRepository().listUsers(rows.map((row) => row.user_id));
	const visible = new Set(users.filter(tagVisibleToOthers).map((user) => user.id.toString()));
	for (const row of rows) {
		const key = row.user_id.toString();
		values.set(key, {guildId: row.guild_id, generation: row.tag_generation ?? 0n, visible: visible.has(key)});
	}
	return values;
}

async function loadTags(keys: Array<string>): Promise<Map<string, GuildTagRecord | null>> {
	const tags = await repository.getManyGuildTags(keys.map((key) => createGuildID(BigInt(key))));
	const values = new Map<string, GuildTagRecord | null>(keys.map((key) => [key, null]));
	for (const [guildId, tag] of tags) values.set(guildId.toString(), tag);
	return values;
}

/** Failures are logged at most once a minute, with a count and never an id, so an outage does not flood the log. */
const WARN_INTERVAL_MS = 60_000;
let lastWarnAt = Number.NEGATIVE_INFINITY;
let suppressedFailures = 0;

function warnFailure(error: unknown): void {
	const now = clock();
	if (now - lastWarnAt < WARN_INTERVAL_MS) {
		suppressedFailures++;
		return;
	}
	const suppressed = suppressedFailures;
	lastWarnAt = now;
	suppressedFailures = 0;
	Logger.warn(
		{error: error instanceof Error ? error.message : String(error), suppressed},
		'Could not resolve community tags; user objects are sent without them',
	);
}

async function resolveOrThrow(keys: Array<string>, forOthers: boolean): Promise<Map<string, UserGuildTagResponse>> {
	const result = new Map<string, UserGuildTagResponse>();
	const worn = await wornByUser.getMany(keys, loadWorn);
	for (const [key, entry] of worn) if (entry && forOthers && !entry.visible) worn.set(key, null);
	const guildKeys = new Set<string>();
	for (const entry of worn.values()) if (entry) guildKeys.add(entry.guildId.toString());
	if (guildKeys.size === 0) return result;
	const tags = await tagByGuild.getMany(guildKeys, loadTags);
	for (const [userKey, entry] of worn) {
		if (!entry) continue;
		const tag = tags.get(entry.guildId.toString());
		// A tag removed and set again is a new generation: the old wearers do not wear it.
		if (tag && tag.generation === entry.generation) result.set(userKey, mapUserGuildTag(entry.guildId, tag));
	}
	return result;
}

/**
 * The tag each of these users wears, by user id, or null when the tags could not be resolved: a failing read is
 * never thrown to the caller (it is logged, rate-limited and without ids, and nothing is cached). Users who wear none
 * (or whose community has no tag now) are left out. Empty when the instance has community tags off for everyone.
 */
async function tryResolveWornTags(
	userIds: Iterable<string | UserID>,
	forOthers = true,
): Promise<Map<string, UserGuildTagResponse> | null> {
	try {
		const keys = [...new Set(Array.from(userIds, (id) => id.toString()))].filter((key) => /^\d{1,20}$/.test(key));
		if (keys.length === 0 || !guildTagsAvailable()) return new Map();
		return await resolveOrThrow(keys, forOthers);
	} catch (error) {
		warnFailure(error);
		return null;
	}
}

/** `tryResolveWornTags`, with a failure answered as "no tags" (the `tag` key is then left out). Never rejects. */
export async function resolveWornTags(userIds: Iterable<string | UserID>): Promise<Map<string, UserGuildTagResponse>> {
	return (await tryResolveWornTags(userIds)) ?? new Map();
}

/** Whether this partial should never show a tag: a deleted account, or a hidden profile's pseudonym. */
function showsNoTag(partial: UserPartialResponse): boolean {
	return partial.username === DELETED_USER_USERNAME || isHiddenPartial(partial);
}

/**
 * Copies of these partial users with `tag` set for those who wear one (and any `tag` key removed from the others),
 * keyed as given. One resolution for the whole batch.
 */
export async function withWornTags<K>(partials: Map<K, UserPartialResponse>): Promise<Map<K, UserPartialResponse>> {
	const tags = await resolveWornTags(Array.from(partials.values(), (partial) => partial.id));
	const result = new Map<K, UserPartialResponse>();
	for (const [key, partial] of partials) result.set(key, applyTag(partial, tags));
	return result;
}

function applyTag(partial: UserPartialResponse, tags: Map<string, UserGuildTagResponse>): UserPartialResponse {
	const tag = showsNoTag(partial) ? undefined : tags.get(partial.id);
	if (tag) return {...partial, tag};
	if (!('tag' in partial)) return partial;
	const {tag: _dropped, ...rest} = partial;
	return rest;
}

/** Sets `tag` in place on user objects built for this response only (message authors and the like). */
export async function decorateInPlace(users: Array<UserPartialResponse>): Promise<void> {
	if (users.length === 0) return;
	const tags = await resolveWornTags(users.map((user) => user.id));
	for (const user of users) {
		const tag = showsNoTag(user) ? undefined : tags.get(user.id);
		if (tag) user.tag = tag;
		else delete user.tag;
	}
}

/** After a user's choice changed in this process: serve the new one at once. */
export function primeWornGuild(userId: UserID, worn: Worn | null): void {
	wornByUser.prime(userId.toString(), worn);
}

/** After a user changed in this process (their profile may now be hidden or restricted): read them again. */
export function forgetWornGuild(userId: UserID): void {
	wornByUser.forget(userId.toString());
}

/** After a community's tag changed in this process: read it again on next use. */
export function forgetGuildTag(guildId: GuildID): void {
	tagByGuild.forget(guildId.toString());
}

export function clearGuildTagCachesForTesting(): void {
	wornByUser.clear();
	tagByGuild.clear();
	lastWarnAt = Number.NEGATIVE_INFINITY;
	suppressedFailures = 0;
}

export function setGuildTagClockForTesting(next: (() => number) | null): void {
	clock = next ?? Date.now;
}

/**
 * The current user's own object with `tag` set (object or null): `GET /users/@me`, READY's user and `USER_UPDATE`.
 * Unchanged when the instance has community tags off for everyone, and when the tag could not be resolved: the key
 * is then left out (never null), so a client keeps the tag it holds. Never rejects.
 */
export async function withOwnGuildTag<T extends object>(
	response: T,
	user: User,
	options: {forOthers: boolean},
): Promise<T> {
	if (!guildTagsAvailable()) return response;
	// Decided before the read: a hidden profile shows no tag even while tags cannot be read.
	if (options.forOthers && !tagVisibleToOthers(user)) return {...response, tag: null};
	const tags = await tryResolveWornTags([user.id], false);
	if (tags === null) return response;
	return {...response, tag: tags.get(user.id.toString()) ?? null};
}

interface MessageUsers {
	author?: UserPartialResponse | null;
	mentions?: Array<UserPartialResponse> | null;
	users?: Array<UserPartialResponse> | null;
	referenced_message?: MessageUsers | null;
}

function collectMessageUsers(message: MessageUsers | null | undefined, into: Array<UserPartialResponse>): void {
	if (!message) return;
	if (message.author) into.push(message.author);
	for (const user of message.mentions ?? []) into.push(user);
	for (const user of message.users ?? []) into.push(user);
	collectMessageUsers(message.referenced_message, into);
}

/**
 * Sets the worn community tag on every user of these message responses, in place: `author`, `mentions`, `users`, and
 * the same in `referenced_message`. One resolution for all of them. The messages service knows nothing of community
 * tags, and builds fresh objects for each request, so they are decorated here.
 */
export async function decorateMessageResponses(messages: ReadonlyArray<MessageUsers>): Promise<void> {
	const users: Array<UserPartialResponse> = [];
	for (const message of messages) collectMessageUsers(message, users);
	await decorateInPlace(users);
}
