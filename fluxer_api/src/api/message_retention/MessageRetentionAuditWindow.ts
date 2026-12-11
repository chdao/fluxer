// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, type GuildID} from '@app/api/BrandedTypes';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

/**
 * The hourly `MESSAGE_RETENTION_DELETE` audit entry (charles/fluxer-native#1589): each run adds what it deleted in a
 * community to that community's pending counts, and one entry carrying the sums is written once an hour has passed
 * since the first counts of the window. Kept in Valkey:
 * - `message_retention:audit:<guild id>`: JSON `{window_start, count, channel_count, thread_count}`, TTL 2 h (a
 *   safety net: a window is flushed after 1 h, by the run within 5 minutes of it);
 * - `message_retention:audit:pending`: the ids of communities with pending counts, so a community dropped from the
 *   retention index still gets its last entry.
 *
 * Only the retention job writes these, and only while it holds the run lock, so the read-modify-write in `add` does
 * not race. A flush takes the counts with an atomic GETDEL and then writes the entry; if the write fails the counts
 * are put back. A crash between the two loses that window's entry (at most once, never counted twice).
 */
const AUDIT_WINDOW_MS = 3_600_000;
const KEY_PREFIX = 'message_retention:audit:';
const PENDING_KEY = 'message_retention:audit:pending';
const TTL_SECONDS = 7200;

export interface AuditCounts {
	count: number;
	channel_count: number;
	thread_count: number;
}

interface StoredWindow extends AuditCounts {
	window_start: number;
}

export interface MessageRetentionAuditWindow {
	/** Adds a run's counts for a community; opens a window at `now` when none is open. */
	add(guildId: GuildID, counts: AuditCounts, now: number): Promise<void>;
	/** Communities with pending counts. */
	pending(): Promise<Array<GuildID>>;
	/** Takes a community's counts when its window is at least an hour old; null when not due (or none). */
	takeIfDue(guildId: GuildID, now: number): Promise<{counts: AuditCounts; windowStart: number} | null>;
	/** Puts counts back after a failed write, merged with any added since. */
	restore(guildId: GuildID, counts: AuditCounts, windowStart: number): Promise<void>;
}

type WindowKv = Pick<IKVProvider, 'get' | 'set' | 'getdel' | 'sadd' | 'srem' | 'smembers' | 'expire'>;

function keyOf(guildId: GuildID): string {
	return `${KEY_PREFIX}${guildId}`;
}

function parse(value: string | null): StoredWindow | null {
	if (value === null) return null;
	try {
		const parsed = JSON.parse(value) as Partial<StoredWindow>;
		const number = (field: unknown) => (typeof field === 'number' && Number.isFinite(field) ? field : 0);
		return {
			window_start: number(parsed.window_start),
			count: number(parsed.count),
			channel_count: number(parsed.channel_count),
			thread_count: number(parsed.thread_count),
		};
	} catch {
		return null;
	}
}

export function kvMessageRetentionAuditWindow(kv: WindowKv): MessageRetentionAuditWindow {
	const write = async (guildId: GuildID, window: StoredWindow) => {
		await kv.set(keyOf(guildId), JSON.stringify(window), 'EX', TTL_SECONDS);
		await kv.sadd(PENDING_KEY, guildId.toString());
		await kv.expire(PENDING_KEY, TTL_SECONDS);
	};
	return {
		async add(guildId, counts, now) {
			const current = parse(await kv.get(keyOf(guildId)));
			await write(guildId, {
				window_start: current?.window_start ?? now,
				count: (current?.count ?? 0) + counts.count,
				channel_count: (current?.channel_count ?? 0) + counts.channel_count,
				thread_count: (current?.thread_count ?? 0) + counts.thread_count,
			});
		},
		async pending() {
			const ids = await kv.smembers(PENDING_KEY);
			return ids.filter((id) => /^\d{1,20}$/.test(id)).map((id) => createGuildID(BigInt(id)));
		},
		async takeIfDue(guildId, now) {
			const current = parse(await kv.get(keyOf(guildId)));
			if (current === null) {
				await kv.srem(PENDING_KEY, guildId.toString());
				return null;
			}
			if (now - current.window_start < AUDIT_WINDOW_MS) return null;
			const taken = parse(await kv.getdel(keyOf(guildId)));
			await kv.srem(PENDING_KEY, guildId.toString());
			if (taken === null) return null;
			return {
				counts: {count: taken.count, channel_count: taken.channel_count, thread_count: taken.thread_count},
				windowStart: taken.window_start,
			};
		},
		async restore(guildId, counts, windowStart) {
			const current = parse(await kv.get(keyOf(guildId)));
			await write(guildId, {
				window_start: Math.min(windowStart, current?.window_start ?? windowStart),
				count: (current?.count ?? 0) + counts.count,
				channel_count: (current?.channel_count ?? 0) + counts.channel_count,
				thread_count: (current?.thread_count ?? 0) + counts.thread_count,
			});
		},
	};
}
