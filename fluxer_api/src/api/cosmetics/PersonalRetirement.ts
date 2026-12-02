// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The KV sorted sets behind personal banners' delayed work (personal banners plan, Global Constraints and Decisions
 * 3-5). The worker has no real delayed jobs, so every delay is a due time in a sorted set that the per-minute cron
 * `settlePersonalNameplates` drains (Task 9):
 * - `personal_nameplate:retired`: storage keys `nameplates/{id}/{digest}` of pictures that stopped being current,
 *   due `PERSONAL_NAMEPLATE_RETIRE_GRACE_MS` later. Nothing else deletes a personal picture: the cron deletes one
 *   only if no row names that digest for that id when it runs (lesson a).
 * - `personal_nameplate:settle`: banner ids whose member updates are sent once more after
 *   `PERSONAL_NAMEPLATE_SETTLE_MS`, past every process's resolve cache.
 * - `personal_nameplate:jobs`: the ledger. Every personal job is written here before it is queued and removed when it
 *   finishes; the cron queues again an entry still here at its due time (`PERSONAL_JOB_RETRY_MS` later).
 *
 * No key and no member names a user (lesson b): members are banner ids, guild ids or storage keys. Every pass takes
 * at most a batch of due members per run, so a backlog drains over several runs instead of stalling one.
 */

import type {PersonalClearJob} from '@app/api/cosmetics/CosmeticsCleanup';
import {stripAnimationPrefix} from '@app/api/infrastructure/AssetEntitlementUtils';
import {Logger} from '@app/api/Logger';
import {
	PERSONAL_CRON_BATCH,
	PERSONAL_JOB_RETRY_MS,
	PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
	PERSONAL_NAMEPLATE_SETTLE_MS,
} from '@fluxer/constants/src/CosmeticsConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

export const PERSONAL_SETTLE_KEY = 'personal_nameplate:settle';
export const PERSONAL_RETIRED_KEY = 'personal_nameplate:retired';
export const PERSONAL_JOBS_KEY = 'personal_nameplate:jobs';

/** A ledger entry: the job it stands for, by banner id or by community id. */
export type PersonalLedgerEntry =
	| `replaced:${string}`
	| `deleted:${string}`
	| `display:${string}`
	| `flag_display:${string}`
	| `external_display:${string}`
	| `wear_elsewhere:${string}`;

export const PersonalLedger = {
	replaced: (nameplateId: bigint): PersonalLedgerEntry => `replaced:${nameplateId}`,
	deleted: (nameplateId: bigint): PersonalLedgerEntry => `deleted:${nameplateId}`,
	display: (guildId: bigint): PersonalLedgerEntry => `display:${guildId}`,
	/** The flag banner display walk of a community (flag banners), on the same ledger. */
	flagDisplay: (guildId: bigint): PersonalLedgerEntry => `flag_display:${guildId}`,
	/** A community's "banners from other communities" display walk (`HIDE_EXTERNAL_NAMEPLATES`, #1541). */
	externalDisplay: (guildId: bigint): PersonalLedgerEntry => `external_display:${guildId}`,
	/** A community kept its banners inside it (`NO_WEAR_ELSEWHERE`, #1541): its banners come off elsewhere. */
	wearElsewhere: (guildId: bigint): PersonalLedgerEntry => `wear_elsewhere:${guildId}`,
} as const;

const LEDGER_ENTRY = /^(replaced|deleted|display|flag_display|external_display|wear_elsewhere):(\d{1,20})$/;
const RETIRED_KEY = /^nameplates\/(\d{1,20})\/([0-9a-f]{8})$/;
const BANNER_ID = /^\d{1,20}$/;

/** The job a ledger entry stands for, or null for an entry this code does not know. */
export function parsePersonalLedgerEntry(entry: string): PersonalClearJob | null {
	const match = LEDGER_ENTRY.exec(entry);
	if (!match) return null;
	const id = BigInt(match[2]!);
	switch (match[1]) {
		case 'replaced':
			return {kind: 'personal_replaced', nameplateId: id};
		case 'deleted':
			return {kind: 'personal_deleted', nameplateId: id};
		case 'flag_display':
			return {kind: 'flag_display_changed', guildId: id};
		case 'external_display':
			return {kind: 'external_display_changed', guildId: id};
		case 'wear_elsewhere':
			return {kind: 'wear_elsewhere_disabled', guildId: id};
		default:
			return {kind: 'personal_display_changed', guildId: id};
	}
}

/** A retired picture: its storage key, and the banner id and digest it names. */
export interface RetiredPicture {
	key: string;
	nameplateId: bigint;
	digest: string;
}

/** What the cron did with a due retired picture: deleted it, or kept it because a row names it again. */
export type RetiredOutcome = 'deleted' | 'kept';

export function parseRetiredKey(key: string): RetiredPicture | null {
	const match = RETIRED_KEY.exec(key);
	if (!match) return null;
	return {key, nameplateId: BigInt(match[1]!), digest: match[2]!};
}

/** The storage key of a personal picture; `hash` may carry the `a_` prefix. */
export function personalStorageKey(nameplateId: bigint, hash: string): string {
	return `nameplates/${nameplateId}/${stripAnimationPrefix(hash)}`;
}

export class PersonalRetirement {
	/** The last ledger score this instance wrote: each is above it, so two copies of a job never share one. */
	private lastLedgerAt = 0;

	constructor(
		private readonly kv: Pick<IKVProvider, 'zadd' | 'zrem' | 'zrangebyscore'>,
		private readonly clock: () => number = Date.now,
	) {}

	/**
	 * Puts a picture that is no longer current into the retired set, due after the grace. Retiring a key already
	 * there pushes its due time back, which is what a picture current again for a moment needs.
	 */
	async retirePicture(nameplateId: bigint, hash: string): Promise<void> {
		await this.kv.zadd(
			PERSONAL_RETIRED_KEY,
			this.clock() + PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
			personalStorageKey(nameplateId, hash),
		);
	}

	/** Asks the cron to send the banner's member updates once more, after every process's cache has expired. */
	async markSettle(nameplateId: bigint): Promise<void> {
		await this.kv.zadd(PERSONAL_SETTLE_KEY, this.clock() + PERSONAL_NAMEPLATE_SETTLE_MS, nameplateId.toString());
	}

	/**
	 * Records a job before it is queued, due to be queued again if it has not finished by then. Answers the score
	 * written, which the job carries as `ledgerAt`. Recording an entry already there moves it to the new score.
	 */
	async ledgerAdd(entry: PersonalLedgerEntry): Promise<number> {
		const at = this.nextLedgerAt(this.clock());
		await this.kv.zadd(PERSONAL_JOBS_KEY, at, entry);
		return at;
	}

	/**
	 * Removes a finished job from the ledger, unless a later copy of it has been recorded since this copy was
	 * (`ledgerAt` is this copy's score, and the entry has moved on): one entry stands for every copy of a job, and
	 * the later copy may still be lost, so the entry stays until that copy finishes or the cron queues it again. A
	 * job without `ledgerAt` (queued before scores travelled with it) removes the entry as before.
	 *
	 * The check and the removal are two calls: a copy recorded in between is taken off with this one. It is queued
	 * all the same, so it is lost only if it is also dropped in that window.
	 */
	async ledgerDone(entry: PersonalLedgerEntry, ledgerAt?: number): Promise<void> {
		if (ledgerAt !== undefined) {
			const unchanged = await this.kv.zrangebyscore(
				PERSONAL_JOBS_KEY,
				ledgerAt,
				ledgerAt,
				'LIMIT',
				0,
				PERSONAL_CRON_BATCH,
			);
			if (!unchanged.includes(entry)) return;
		}
		await this.kv.zrem(PERSONAL_JOBS_KEY, entry);
	}

	/** A ledger score `PERSONAL_JOB_RETRY_MS` after `now`, above every score this instance wrote before. */
	private nextLedgerAt(now: number): number {
		this.lastLedgerAt = Math.max(now + PERSONAL_JOB_RETRY_MS, this.lastLedgerAt + 1);
		return this.lastLedgerAt;
	}

	/**
	 * The cron's settle pass: at most `limit` banner ids due by `now`, each handed to `queue` (which queues one
	 * `personal_replaced` job, with no delay) after its ledger entry is written, then taken out of the set. A queue
	 * that fails stops the pass; what it did not reach stays due for the next run.
	 */
	async drainSettled(
		now: number,
		limit: number,
		queue: (nameplateId: bigint, ledgerAt: number) => Promise<void>,
	): Promise<number> {
		let settled = 0;
		for (const member of await this.due(PERSONAL_SETTLE_KEY, now, limit)) {
			if (!BANNER_ID.test(member)) {
				Logger.warn({member}, 'Dropped a malformed personal banner settle entry');
				await this.kv.zrem(PERSONAL_SETTLE_KEY, member);
				continue;
			}
			const nameplateId = BigInt(member);
			const ledgerAt = await this.ledgerAdd(PersonalLedger.replaced(nameplateId));
			await queue(nameplateId, ledgerAt);
			await this.kv.zrem(PERSONAL_SETTLE_KEY, member);
			settled++;
		}
		return settled;
	}

	/**
	 * The cron's checked deletion: at most `limit` retired pictures due by `now`, each handed to `settle`, which
	 * deletes it unless a row names it again at that moment (lesson a). Either way it leaves the set: a kept picture
	 * is current, and whatever stops it being current retires it again. `settle` takes it out of the set itself,
	 * with `remove`, while it still holds the owner's slot lock: every retire runs under that lock, so a retire of the
	 * same key just after the check (a replace away from a kept picture) lands after the removal and is not erased by
	 * it. A picture whose `settle` fails stays in the set, due again after the grace, so it never holds up the others.
	 */
	async drainRetired(
		now: number,
		limit: number,
		settle: (picture: RetiredPicture, remove: () => Promise<void>) => Promise<RetiredOutcome>,
	): Promise<{deleted: number; kept: number}> {
		const counts = {deleted: 0, kept: 0};
		for (const key of await this.due(PERSONAL_RETIRED_KEY, now, limit)) {
			const picture = parseRetiredKey(key);
			if (!picture) {
				Logger.warn({key}, 'Dropped a malformed retired personal banner key');
				await this.kv.zrem(PERSONAL_RETIRED_KEY, key);
				continue;
			}
			try {
				const outcome = await settle(picture, async () => {
					await this.kv.zrem(PERSONAL_RETIRED_KEY, key);
				});
				counts[outcome]++;
			} catch (error) {
				// The banner id only: never with its owner (lesson b).
				Logger.error(
					{error, nameplateId: picture.nameplateId.toString()},
					'Failed to settle a retired personal banner picture; trying again later',
				);
				await this.kv.zadd(PERSONAL_RETIRED_KEY, now + PERSONAL_NAMEPLATE_RETIRE_GRACE_MS, key);
			}
		}
		return counts;
	}

	/**
	 * The cron's ledger pass: at most `limit` jobs still on the ledger at their due time `now` (lost to a redeploy, a
	 * crash or an old worker), each due again `PERSONAL_JOB_RETRY_MS` later and handed to `queue`. The entry stays on
	 * the ledger until the job finishes.
	 */
	async requeueOverdue(now: number, limit: number, queue: (job: PersonalClearJob) => Promise<void>): Promise<number> {
		let requeued = 0;
		for (const entry of await this.due(PERSONAL_JOBS_KEY, now, limit)) {
			const job = parsePersonalLedgerEntry(entry);
			if (!job) {
				Logger.warn({entry}, 'Dropped a malformed personal banner ledger entry');
				await this.kv.zrem(PERSONAL_JOBS_KEY, entry);
				continue;
			}
			const ledgerAt = this.nextLedgerAt(now);
			await this.kv.zadd(PERSONAL_JOBS_KEY, ledgerAt, entry);
			await queue({...job, ledgerAt});
			requeued++;
		}
		return requeued;
	}

	/** At most `limit` members of the set due by `now`, earliest first. */
	private due(key: string, now: number, limit: number): Promise<Array<string>> {
		return this.kv.zrangebyscore(key, '-inf', now, 'LIMIT', 0, limit);
	}
}
