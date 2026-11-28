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
 * No key and no member names a user (lesson b): members are banner ids, guild ids or storage keys.
 */

import {stripAnimationPrefix} from '@app/api/infrastructure/AssetEntitlementUtils';
import {
	PERSONAL_JOB_RETRY_MS,
	PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
	PERSONAL_NAMEPLATE_SETTLE_MS,
} from '@fluxer/constants/src/CosmeticsConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

export const PERSONAL_SETTLE_KEY = 'personal_nameplate:settle';
export const PERSONAL_RETIRED_KEY = 'personal_nameplate:retired';
export const PERSONAL_JOBS_KEY = 'personal_nameplate:jobs';

/** A ledger entry: the job it stands for, by banner id or by community id. */
export type PersonalLedgerEntry = `replaced:${string}` | `deleted:${string}` | `display:${string}`;

export const PersonalLedger = {
	replaced: (nameplateId: bigint): PersonalLedgerEntry => `replaced:${nameplateId}`,
	deleted: (nameplateId: bigint): PersonalLedgerEntry => `deleted:${nameplateId}`,
	display: (guildId: bigint): PersonalLedgerEntry => `display:${guildId}`,
} as const;

/** The storage key of a personal picture; `hash` may carry the `a_` prefix. */
export function personalStorageKey(nameplateId: bigint, hash: string): string {
	return `nameplates/${nameplateId}/${stripAnimationPrefix(hash)}`;
}

export class PersonalRetirement {
	constructor(
		private readonly kv: Pick<IKVProvider, 'zadd' | 'zrem'>,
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

	/** Records a job before it is queued, due to be queued again if it has not finished by then. */
	async ledgerAdd(entry: PersonalLedgerEntry): Promise<void> {
		await this.kv.zadd(PERSONAL_JOBS_KEY, this.clock() + PERSONAL_JOB_RETRY_MS, entry);
	}

	/** Removes a finished job from the ledger. */
	async ledgerDone(entry: PersonalLedgerEntry): Promise<void> {
		await this.kv.zrem(PERSONAL_JOBS_KEY, entry);
	}
}
