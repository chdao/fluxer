// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import type {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {WEARER_PAGE_SIZE} from '@app/api/cosmetics/WearerPaging';
import type {WearerKey} from '@app/api/database/types/CosmeticsTypes';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {Logger} from '@app/api/Logger';
import {createRequestCache, type RequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import {mapWithConcurrency} from '@app/api/utils/ConcurrencyUtils';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import {z} from 'zod';

/** The worker task that runs every clearing job. */
export const CLEAR_NAMEPLATE_WEARERS_TASK = 'clearNameplateWearers';

/** Wearers are cleared this many at a time: one wearer-index page, one batch of member writes. */
export const CLEAR_BATCH_SIZE = WEARER_PAGE_SIZE;

/** Member writes in flight inside one batch. */
const CLEAR_CONCURRENCY = 10;

/** What a clearing job clears (spec 5.6). */
export type ClearJob =
	/** The user left, was kicked from or was banned from `sourceGuildId`: every banner from there comes off. */
	| {kind: 'source_left'; userId: bigint; sourceGuildId: bigint}
	/** The banner was deleted (by its community, an admin, or with its community): every wearer, then media. */
	| {kind: 'nameplate_deleted'; nameplateId: bigint}
	/** A community blocked the banner: its wearers in that community only. */
	| {kind: 'blocked'; guildId: bigint; nameplateId: bigint}
	/** An instance font was deleted: every wearer. */
	| {kind: 'font_deleted'; fontId: bigint};

/** Which worn item a member write takes off, if the member still wears it. */
export type WornMatch = {nameplateId: bigint} | {fontId: bigint} | {sourceGuildId: bigint};

/** `cleared` dispatched one `GUILD_MEMBER_UPDATE`; the others wrote nothing to the member row. */
export type ClearOutcome = 'cleared' | 'not_worn' | 'not_member';

export interface ClearResult {
	/** Batches of at most `CLEAR_BATCH_SIZE` memberships that had something to look at. */
	batches: number;
	/** Memberships whose choice was taken off (one `GUILD_MEMBER_UPDATE` each). */
	cleared: number;
}

/** The member write each wearer goes through (`CosmeticsService` in production). */
export interface MemberCosmeticsClearer {
	clearWornCosmetics(
		guildId: bigint,
		userId: bigint,
		match: WornMatch,
		requestCache?: RequestCache,
	): Promise<ClearOutcome>;
	finishNameplateDeletion(nameplateId: bigint): Promise<void>;
}

export interface CosmeticsCleanupDeps {
	nameplates: Pick<NameplateRepository, 'listWearers' | 'listWearersInGuild'>;
	fonts: Pick<CosmeticFontRepository, 'listWearers'>;
	guildRepository: Pick<GuildRepository, 'getMember' | 'findUnique'>;
	userGuildIds(userId: UserID): Promise<Array<GuildID>>;
	members: MemberCosmeticsClearer;
	/** Loads the users of a batch into the request cache with one read, for the member updates. */
	prefetchUsers(userIds: Array<UserID>, requestCache: RequestCache): Promise<void>;
	/**
	 * The end of a font deletion, once every wearer is cleared: the file, then the row. A font available again (or
	 * never deleted) is left alone; one already gone is done. Errors propagate so the worker retries.
	 */
	finishFontDeletion(fontId: bigint): Promise<void>;
}

const Snowflake = z
	.string()
	.regex(/^\d{1,20}$/)
	.transform((value) => BigInt(value));

const ClearJobPayload = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('source_left'), userId: Snowflake, sourceGuildId: Snowflake}),
	z.object({kind: z.literal('nameplate_deleted'), nameplateId: Snowflake}),
	z.object({kind: z.literal('blocked'), guildId: Snowflake, nameplateId: Snowflake}),
	z.object({kind: z.literal('font_deleted'), fontId: Snowflake}),
]);

/** The job as a worker payload: ids as decimal strings. */
export function clearJobToPayload(job: ClearJob): Record<string, string> {
	const payload: Record<string, string> = {};
	for (const [key, value] of Object.entries(job)) payload[key] = String(value);
	return payload;
}

export function parseClearJob(payload: unknown): ClearJob {
	return ClearJobPayload.parse(payload);
}

/**
 * Queues a clearing job. No job key: a key would let the queue drop a second job for the same banner or
 * membership inside its de-duplication window (a re-block, a second leave after a rejoin), and every job is
 * idempotent anyway.
 */
export async function enqueueClear(job: ClearJob, options: {runAt?: Date} = {}): Promise<void> {
	const {getWorkerService} = await import('@app/api/middleware/ServiceRegistry');
	await getWorkerService().addJob(
		CLEAR_NAMEPLATE_WEARERS_TASK,
		clearJobToPayload(job),
		options.runAt ? {runAt: options.runAt} : undefined,
	);
}

const memberRemovalNameplates = new NameplateRepository();

/**
 * Called when a membership is deleted (leave, kick, ban, account deletion). If the community owns banners,
 * the user may wear one elsewhere, so a `source_left` job clears those. Never throws: a membership removal is
 * not refused because the job could not be queued.
 */
export async function enqueueClearForRemovedMember(guildId: GuildID, userId: UserID): Promise<void> {
	if (guildId === INSTANCE_SCOPE) return;
	try {
		const owned = await memberRemovalNameplates.listByGuild(guildId);
		if (owned.length === 0) return;
		await enqueueClear({kind: 'source_left', userId, sourceGuildId: guildId});
	} catch (error) {
		Logger.error(
			{error, guildId: guildId.toString(), userId: userId.toString()},
			'Failed to queue clearing banners from a community the member left',
		);
	}
}

/**
 * The clearing jobs (spec 5.6). Each walks its wearers once, in pages of `CLEAR_BATCH_SIZE` with a cursor
 * (never restarting from the first page: on the Postgres key-value backend every page reads the whole wearer
 * partition), and sends each membership through `MemberCosmeticsClearer.clearWornCosmetics`, which re-reads the
 * member row and clears only what still matches.
 */
export class CosmeticsCleanup {
	constructor(private readonly deps: CosmeticsCleanupDeps) {}

	async run(job: ClearJob): Promise<ClearResult> {
		switch (job.kind) {
			case 'source_left':
				return this.clearSourceLeft(job.userId, job.sourceGuildId);
			case 'nameplate_deleted': {
				const result = await this.walk(
					(after) => this.deps.nameplates.listWearers(job.nameplateId, after, CLEAR_BATCH_SIZE),
					{nameplateId: job.nameplateId},
				);
				// Only once nobody wears it: the media, then the rows.
				await this.deps.members.finishNameplateDeletion(job.nameplateId);
				return result;
			}
			case 'blocked': {
				const guild = await this.deps.guildRepository.findUnique(createGuildID(job.guildId));
				// Lifted (or the community is gone) before the job ran: nothing to enforce.
				if (!guild?.nameplateBlocklist.has(job.nameplateId)) return {batches: 0, cleared: 0};
				return this.walk(
					(after) =>
						this.deps.nameplates.listWearersInGuild(job.nameplateId, job.guildId, after?.user_id, CLEAR_BATCH_SIZE),
					{nameplateId: job.nameplateId},
				);
			}
			case 'font_deleted': {
				const result = await this.walk(
					(after) => this.deps.fonts.listWearers(job.fontId, after, CLEAR_BATCH_SIZE),
					{fontId: job.fontId},
				);
				// Only once nobody wears it: the file, then the row.
				await this.deps.finishFontDeletion(job.fontId);
				return result;
			}
		}
	}

	/** Pages wearer-index rows with a cursor and clears each page as one batch. */
	private async walk(
		page: (after: WearerKey | undefined) => Promise<Array<WearerKey>>,
		match: WornMatch,
	): Promise<ClearResult> {
		const result: ClearResult = {batches: 0, cleared: 0};
		let after: WearerKey | undefined;
		for (;;) {
			const rows = await page(after);
			if (rows.length === 0) break;
			result.batches++;
			result.cleared += await this.clearBatch(
				rows.map((row) => ({guildId: row.guild_id, userId: row.user_id})),
				match,
			);
			if (rows.length < CLEAR_BATCH_SIZE) break;
			const last = rows[rows.length - 1]!;
			after = {guild_id: last.guild_id, user_id: last.user_id};
		}
		return result;
	}

	/** Every membership of the user whose banner came from the community they left. */
	private async clearSourceLeft(userId: bigint, sourceGuildId: bigint): Promise<ClearResult> {
		const result: ClearResult = {batches: 0, cleared: 0};
		const user = createUserID(userId);
		// Back in the source community before the job ran: they may wear its banners again.
		if (await this.deps.guildRepository.getMember(createGuildID(sourceGuildId), user)) return result;
		const guildIds = await this.deps.userGuildIds(user);
		for (let start = 0; start < guildIds.length; start += CLEAR_BATCH_SIZE) {
			const slice = guildIds.slice(start, start + CLEAR_BATCH_SIZE);
			result.batches++;
			result.cleared += await this.clearBatch(
				slice.map((guildId) => ({guildId, userId})),
				{sourceGuildId},
			);
		}
		return result;
	}

	private async clearBatch(memberships: Array<{guildId: bigint; userId: bigint}>, match: WornMatch): Promise<number> {
		const requestCache = createRequestCache();
		await this.deps.prefetchUsers([...new Set(memberships.map((entry) => createUserID(entry.userId)))], requestCache);
		const outcomes = await mapWithConcurrency(memberships, CLEAR_CONCURRENCY, (entry) =>
			this.deps.members.clearWornCosmetics(entry.guildId, entry.userId, match, requestCache),
		);
		return outcomes.filter((outcome) => outcome === 'cleared').length;
	}
}
