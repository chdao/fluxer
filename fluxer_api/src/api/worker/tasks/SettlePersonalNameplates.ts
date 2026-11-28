// SPDX-License-Identifier: AGPL-3.0-or-later

import {createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import type {PersonalClearJob} from '@app/api/cosmetics/CosmeticsCleanup';
import {withCosmeticsLock} from '@app/api/cosmetics/CosmeticsService';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {enqueuePersonalJob} from '@app/api/cosmetics/PersonalNameplateService';
import {PersonalRetirement, type RetiredOutcome, type RetiredPicture} from '@app/api/cosmetics/PersonalRetirement';
import type {GuildMemberRoleWriteLocks} from '@app/api/guild/services/member/GuildMemberRoleWriteLock';
import {stripAnimationPrefix} from '@app/api/infrastructure/AssetEntitlementUtils';
import type {IPurgeQueue} from '@app/api/infrastructure/CachePurgeQueue';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {getKVClient} from '@app/api/middleware/ServiceRegistry';
import {
	getCacheService,
	getNameplateRepository,
	getPersonalNameplateRepository,
	getPurgeQueue,
	getStorageService,
} from '@app/api/middleware/ServiceSingletons';
import {PERSONAL_CRON_BATCH, PERSONAL_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

export interface PersonalSettleDeps {
	kv: Pick<IKVProvider, 'zadd' | 'zrem' | 'zrangebyscore'>;
	clock: () => number;
	slots: Pick<PersonalNameplateRepository, 'listSlots'>;
	nameplates: Pick<NameplateRepository, 'getById'>;
	/** The per-user slot lock `cosmetics:personal:{userId}` uploads write under. */
	locks: GuildMemberRoleWriteLocks;
	storage: Pick<IStorageService, 'deleteObject'>;
	/** The CDN purge queue (a no-op unless the instance has a purge adapter). */
	purgeQueue: IPurgeQueue;
	/** Queues a personal job on the clearing task, with no delay. */
	queueJob(job: PersonalClearJob): Promise<void>;
}

export interface PersonalSettleResult {
	/** `personal_replaced` jobs queued again for replaces past every process's resolve cache. */
	settled: number;
	/** Retired pictures deleted from the bucket (and their URL queued for a CDN purge). */
	retiredDeleted: number;
	/** Retired pictures a row names again, kept. */
	retiredKept: number;
	/** Jobs still on the ledger at their due time, queued again. */
	requeued: number;
}

function defaultDeps(): PersonalSettleDeps {
	return {
		kv: getKVClient(),
		clock: Date.now,
		slots: getPersonalNameplateRepository(),
		nameplates: getNameplateRepository(),
		locks: getCacheService(),
		storage: getStorageService(),
		purgeQueue: getPurgeQueue(),
		queueJob: enqueuePersonalJob,
	};
}

/**
 * One run of the per-minute personal banner cron (personal banners plan, Decisions 3 and 5; lessons a and d). The
 * worker has no real delayed jobs, so every delay is a KV sorted set drained here, at most `PERSONAL_CRON_BATCH`
 * due members of each set per run, and no job it queues has a `runAt`:
 * 1. the settle set: one `personal_replaced` job per banner id, so an update another process built from its 10 s
 *    cache in the moments after a replace is overwritten;
 * 2. the retired set: each picture is deleted from the CDN bucket (and its URL queued for a purge) only if, when
 *    this runs and under the owner's slot lock, neither the banner's available by-id row nor its slot names that
 *    digest; else it is kept;
 * 3. the ledger: each job still there at its due time is queued again, due again `PERSONAL_JOB_RETRY_MS` later.
 *
 * This is the only code that deletes a personal picture.
 */
export async function settlePersonalNameplates(
	overrides: Partial<PersonalSettleDeps> = {},
): Promise<PersonalSettleResult> {
	const deps: PersonalSettleDeps = {...defaultDeps(), ...overrides};
	const now = deps.clock();
	const retirement = new PersonalRetirement(deps.kv, deps.clock);
	const settled = await retirement.drainSettled(now, PERSONAL_CRON_BATCH, (nameplateId) =>
		deps.queueJob({kind: 'personal_replaced', nameplateId}),
	);
	const retired = await retirement.drainRetired(now, PERSONAL_CRON_BATCH, (picture) =>
		deleteUnlessNamed(deps, picture),
	);
	const requeued = await retirement.requeueOverdue(now, PERSONAL_CRON_BATCH, (job) => deps.queueJob(job));
	return {settled, retiredDeleted: retired.deleted, retiredKept: retired.kept, requeued};
}

/**
 * Deletes a retired picture unless a row names it now. Content-hashed keys make this check necessary: the same
 * picture uploaded again into the same slot has the same key. The check and the deletion hold the owner's slot
 * lock, which every upload holds while it stores its picture and writes the rows, so an upload of the same picture
 * cannot land between them. "Named" is the banner's by-id row while available, or its slot while not empty; an
 * unavailable by-id row (a deleted banner, a deleted account) keeps its last hash and names nothing.
 */
async function deleteUnlessNamed(deps: PersonalSettleDeps, picture: RetiredPicture): Promise<RetiredOutcome> {
	const first = await deps.nameplates.getById(picture.nameplateId);
	// Not a personal banner's row: this set never deletes anything else.
	if (first && (first.guild_id !== PERSONAL_SCOPE || first.owner_id == null)) return 'kept';
	const ownerId = first?.owner_id ?? null;
	const check = async (): Promise<RetiredOutcome> => {
		if (ownerId != null) {
			const byId = await deps.nameplates.getById(picture.nameplateId);
			if (byId?.available && stripAnimationPrefix(byId.hash) === picture.digest) return 'kept';
			const slot = (await deps.slots.listSlots(createUserID(ownerId))).find(
				(row) => row.nameplate_id === picture.nameplateId,
			);
			if (slot && slot.state !== 'empty' && slot.hash != null && stripAnimationPrefix(slot.hash) === picture.digest) {
				return 'kept';
			}
		}
		await deps.storage.deleteObject(Config.s3.buckets.cdn, picture.key);
		return 'deleted';
	};
	const outcome =
		ownerId == null ? await check() : await withCosmeticsLock(deps.locks, `cosmetics:personal:${ownerId}`, check);
	if (outcome === 'deleted') await deps.purgeQueue.addUrls([`${Config.endpoints.media}/${picture.key}.webp`]);
	return outcome;
}

const settlePersonalNameplatesTask: WorkerTaskHandler = async (_payload, helpers) => {
	const result = await settlePersonalNameplates();
	helpers.logger.info(result, 'Settled personal name banners');
};

export default settlePersonalNameplatesTask;
