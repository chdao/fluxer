// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The ledger of community tag removal walks (charles/fluxer-native#1530), the same pattern as the personal banner
 * ledger: the KV sorted set `guild_tag:jobs`, one entry per community whose wearers are being cleared
 * (`tag_gone:<guild id>`, no user id), written before the job is queued and removed when it finishes. The per-minute
 * cron queues again an entry still there at its due time (`GUILD_TAG_JOB_RETRY_MS` later), so a job lost to a
 * redeploy, a crash or an old worker runs anyway. No delayed job is used.
 */

import {Logger} from '@app/api/Logger';
import {GUILD_TAG_BATCH, GUILD_TAG_JOB_RETRY_MS} from '@fluxer/constants/src/GuildTagConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

export const GUILD_TAG_JOBS_KEY = 'guild_tag:jobs';

export type GuildTagLedgerEntry = `tag_gone:${string}`;

export function tagGoneEntry(guildId: bigint): GuildTagLedgerEntry {
	return `tag_gone:${guildId}`;
}

const LEDGER_ENTRY = /^tag_gone:(\d{1,20})$/;

/** The community a ledger entry names, or null for an entry this code does not know. */
export function parseGuildTagLedgerEntry(entry: string): bigint | null {
	const match = LEDGER_ENTRY.exec(entry);
	return match ? BigInt(match[1]!) : null;
}

export class GuildTagLedger {
	/** The last score this instance wrote: each is above it, so two copies of a job never share one. */
	private lastLedgerAt = 0;

	constructor(
		private readonly kv: Pick<IKVProvider, 'zadd' | 'zrem' | 'zrangebyscore'>,
		private readonly clock: () => number = Date.now,
	) {}

	/** Records a walk before it is queued; answers the score, which the job carries as `ledgerAt`. */
	async add(entry: GuildTagLedgerEntry): Promise<number> {
		const at = this.nextLedgerAt(this.clock());
		await this.kv.zadd(GUILD_TAG_JOBS_KEY, at, entry);
		return at;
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
		queue: (guildId: bigint, ledgerAt: number) => Promise<void>,
	): Promise<number> {
		let requeued = 0;
		for (const entry of await this.kv.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', now, 'LIMIT', 0, limit)) {
			const guildId = parseGuildTagLedgerEntry(entry);
			if (guildId === null) {
				Logger.warn('Dropped a malformed community tag ledger entry');
				await this.kv.zrem(GUILD_TAG_JOBS_KEY, entry);
				continue;
			}
			const ledgerAt = this.nextLedgerAt(now);
			await this.kv.zadd(GUILD_TAG_JOBS_KEY, ledgerAt, entry);
			await queue(guildId, ledgerAt);
			requeued++;
		}
		return requeued;
	}

	private nextLedgerAt(now: number): number {
		this.lastLedgerAt = Math.max(now + GUILD_TAG_JOB_RETRY_MS, this.lastLedgerAt + 1);
		return this.lastLedgerAt;
	}
}
