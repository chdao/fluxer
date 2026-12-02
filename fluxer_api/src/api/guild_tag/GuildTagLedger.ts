// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The ledger of community tag walks (charles/fluxer-native#1530), the same pattern as the personal banner ledger: the
 * KV sorted set `guild_tag:jobs`, one entry per community walk, never a user id:
 * - `tag_gone:<guild id>`: the community removed its tag or was deleted; every wearer is cleared. Written before its
 *   job is queued.
 * - `reconcile:<guild id>`: every wearer who is no longer a member is cleared. Written (only when absent) when a
 *   wearer leaves, next to that wearer's own `wearer_left` job, and for every community wearers name by the operator
 *   action `POST /admin/guild-tags/reconciles`: the repair for a `wearer_left` job that was lost, or never queued by
 *   old code.
 * - `tag_edit:<guild id>`: the community edited what its wearers show (text or badge); each wearer still wearing it is
 *   sent their own updates, so those who see them outside the community see the edit. Written (its score moved on)
 *   at every such edit, before its job is queued: a job whose `ledgerAt` is no longer the entry's score was overtaken
 *   by a later edit and walks nobody, so edits in quick succession walk the wearers once.
 * An entry is removed when its walk finishes. The per-minute cron queues again an entry still there at its due time
 * (`GUILD_TAG_JOB_RETRY_MS` after it was written), so a job lost to a redeploy, a crash or an old worker runs anyway.
 * No delayed job is used.
 */

import {Logger} from '@app/api/Logger';
import {GUILD_TAG_BATCH, GUILD_TAG_JOB_RETRY_MS} from '@fluxer/constants/src/GuildTagConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

export const GUILD_TAG_JOBS_KEY = 'guild_tag:jobs';

export type GuildTagWalk = 'tag_gone' | 'reconcile' | 'tag_edit';
export type GuildTagLedgerEntry = `${GuildTagWalk}:${string}`;

export function tagGoneEntry(guildId: bigint): GuildTagLedgerEntry {
	return `tag_gone:${guildId}`;
}

export function reconcileEntry(guildId: bigint): GuildTagLedgerEntry {
	return `reconcile:${guildId}`;
}

export function tagEditEntry(guildId: bigint): GuildTagLedgerEntry {
	return `tag_edit:${guildId}`;
}

export function walkEntry(kind: GuildTagWalk, guildId: bigint): GuildTagLedgerEntry {
	return `${kind}:${guildId}`;
}

const LEDGER_ENTRY = /^(tag_gone|reconcile|tag_edit):(\d{1,20})$/;

/** The walk and community a ledger entry names, or null for an entry this code does not know. */
export function parseGuildTagLedgerEntry(entry: string): {kind: GuildTagWalk; guildId: bigint} | null {
	const match = LEDGER_ENTRY.exec(entry);
	return match ? {kind: match[1] as GuildTagWalk, guildId: BigInt(match[2]!)} : null;
}

export class GuildTagLedger {
	/** The last score this instance wrote: each is above it, so two copies of a job never share one. */
	private lastLedgerAt = 0;

	constructor(
		private readonly kv: Pick<IKVProvider, 'zadd' | 'zrem' | 'zrangebyscore' | 'zscore'>,
		private readonly clock: () => number = Date.now,
	) {}

	/** Records a walk before it is queued; answers the score, which the job carries as `ledgerAt`. */
	async add(entry: GuildTagLedgerEntry): Promise<number> {
		const at = this.nextLedgerAt(this.clock());
		await this.kv.zadd(GUILD_TAG_JOBS_KEY, at, entry);
		return at;
	}

	/**
	 * Records a walk only when it is not on the ledger already (so a busy community is walked at most once per
	 * `GUILD_TAG_JOB_RETRY_MS`); answers its score when added, null when it was there.
	 */
	async addIfAbsent(entry: GuildTagLedgerEntry): Promise<number | null> {
		if ((await this.kv.zscore(GUILD_TAG_JOBS_KEY, entry)) !== null) return null;
		return this.add(entry);
	}

	/** The entry's score (the `ledgerAt` of its latest copy), or null when it is not on the ledger. */
	async score(entry: GuildTagLedgerEntry): Promise<number | null> {
		const score = await this.kv.zscore(GUILD_TAG_JOBS_KEY, entry);
		return score === null ? null : Number(score);
	}

	/** Removes a finished walk, unless a later copy was recorded since this one (its score moved on). */
	async done(entry: GuildTagLedgerEntry, ledgerAt?: number): Promise<void> {
		if (ledgerAt !== undefined) {
			const unchanged = await this.kv.zrangebyscore(
				GUILD_TAG_JOBS_KEY,
				ledgerAt,
				ledgerAt,
				'LIMIT',
				0,
				GUILD_TAG_BATCH,
			);
			if (!unchanged.includes(entry)) return;
		}
		await this.kv.zrem(GUILD_TAG_JOBS_KEY, entry);
	}

	/**
	 * The cron's pass: at most `limit` walks still on the ledger at their due time `now`, each due again later and handed
	 * to `queue`. The entry stays until its walk finishes. An entry this code does not know is dropped (not logged: the
	 * ledger never names a user, but nothing here needs to print it either).
	 */
	async requeueOverdue(
		now: number,
		limit: number,
		queue: (walk: {kind: GuildTagWalk; guildId: bigint}, ledgerAt: number) => Promise<void>,
	): Promise<number> {
		let requeued = 0;
		for (const entry of await this.kv.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', now, 'LIMIT', 0, limit)) {
			const walk = parseGuildTagLedgerEntry(entry);
			if (walk === null) {
				Logger.warn('Dropped a malformed community tag ledger entry');
				await this.kv.zrem(GUILD_TAG_JOBS_KEY, entry);
				continue;
			}
			const ledgerAt = this.nextLedgerAt(now);
			await this.kv.zadd(GUILD_TAG_JOBS_KEY, ledgerAt, entry);
			await queue(walk, ledgerAt);
			requeued++;
		}
		return requeued;
	}

	private nextLedgerAt(now: number): number {
		this.lastLedgerAt = Math.max(now + GUILD_TAG_JOB_RETRY_MS, this.lastLedgerAt + 1);
		return this.lastLedgerAt;
	}
}
