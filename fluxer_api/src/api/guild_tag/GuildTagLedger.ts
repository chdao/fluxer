// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The ledger of community tag walks (charles/fluxer-native#1530), the same pattern as the personal banner ledger: the
 * KV sorted set `guild_tag:jobs`, one entry per community walk, never a user id:
 * - `tag_gone:<guild id>`: the community removed its tag or was deleted; every wearer is cleared;
 * - `reconcile:<guild id>`: a wearer left; every wearer who is no longer a member is cleared (the repair for a lost
 *   `wearer_left` job, an old worker or an old API pod that queued nothing).
 * An entry is written before its job is queued (a `reconcile` entry only when absent, so it runs at most once per
 * `GUILD_TAG_JOB_RETRY_MS` however busy the community) and removed when the walk finishes. The per-minute cron queues
 * again an entry still there at its due time, so a lost job runs anyway. No delayed job is used.
 *
 * `guild_tag:tagged` holds every community with a tag, scored by when its next periodic reconcile is due
 * (`GUILD_TAG_RECONCILE_EVERY_MS`); the cron takes a few due ones each minute. That pass is what repairs choices left
 * behind while old code ran (a rollback).
 */

import {Logger} from '@app/api/Logger';
import {
	GUILD_TAG_BATCH,
	GUILD_TAG_JOB_RETRY_MS,
	GUILD_TAG_RECONCILE_EVERY_MS,
} from '@fluxer/constants/src/GuildTagConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

export const GUILD_TAG_JOBS_KEY = 'guild_tag:jobs';

export const GUILD_TAG_TAGGED_KEY = 'guild_tag:tagged';

export type GuildTagWalk = 'tag_gone' | 'reconcile';
export type GuildTagLedgerEntry = `${GuildTagWalk}:${string}`;

export function tagGoneEntry(guildId: bigint): GuildTagLedgerEntry {
	return `tag_gone:${guildId}`;
}

export function reconcileEntry(guildId: bigint): GuildTagLedgerEntry {
	return `reconcile:${guildId}`;
}

const LEDGER_ENTRY = /^(tag_gone|reconcile):(\d{1,20})$/;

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

	/** Records a walk only when it is not on the ledger already; answers whether it was added. */
	async addIfAbsent(entry: GuildTagLedgerEntry): Promise<boolean> {
		if ((await this.kv.zscore(GUILD_TAG_JOBS_KEY, entry)) !== null) return false;
		await this.add(entry);
		return true;
	}

	/** A community now has a tag: its periodic reconcile is due `GUILD_TAG_RECONCILE_EVERY_MS` from now. */
	async markTagged(guildId: bigint): Promise<void> {
		if ((await this.kv.zscore(GUILD_TAG_TAGGED_KEY, guildId.toString())) !== null) return;
		await this.kv.zadd(GUILD_TAG_TAGGED_KEY, this.clock() + GUILD_TAG_RECONCILE_EVERY_MS, guildId.toString());
	}

	/** A community's tag is gone (its removal walk takes over). */
	async unmarkTagged(guildId: bigint): Promise<void> {
		await this.kv.zrem(GUILD_TAG_TAGGED_KEY, guildId.toString());
	}

	/**
	 * The cron's slow pass: at most `limit` tagged communities whose periodic reconcile is due by `now`, each due again
	 * `GUILD_TAG_RECONCILE_EVERY_MS` later and handed to `queue` with its `reconcile` ledger entry (only when that walk
	 * is not on the ledger already).
	 */
	async reconcileDue(
		now: number,
		limit: number,
		queue: (guildId: bigint, ledgerAt: number) => Promise<void>,
	): Promise<number> {
		let queued = 0;
		for (const member of await this.kv.zrangebyscore(GUILD_TAG_TAGGED_KEY, '-inf', now, 'LIMIT', 0, limit)) {
			if (!/^\d{1,20}$/.test(member)) {
				await this.kv.zrem(GUILD_TAG_TAGGED_KEY, member);
				continue;
			}
			await this.kv.zadd(GUILD_TAG_TAGGED_KEY, now + GUILD_TAG_RECONCILE_EVERY_MS, member);
			const entry = reconcileEntry(BigInt(member));
			if ((await this.kv.zscore(GUILD_TAG_JOBS_KEY, entry)) !== null) continue;
			await queue(BigInt(member), await this.add(entry));
			queued++;
		}
		return queued;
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
