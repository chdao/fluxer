// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import type {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {PersonalLedger, type PersonalRetirement} from '@app/api/cosmetics/PersonalRetirement';
import {WEARER_PAGE_SIZE} from '@app/api/cosmetics/WearerPaging';
import type {WearerKey} from '@app/api/database/types/CosmeticsTypes';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {Logger} from '@app/api/Logger';
import {createRequestCache, type RequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {GuildMember} from '@app/api/models/GuildMember';
import {mapWithConcurrency} from '@app/api/utils/ConcurrencyUtils';
import {INSTANCE_SCOPE, NAMEPLATE_FLAGS} from '@fluxer/constants/src/CosmeticsConstants';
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
	| {kind: 'font_deleted'; fontId: bigint}
	/**
	 * A personal banner's picture was replaced (personal banners spec 5.6): its member updates are sent again from
	 * the by-id row as it is now, wherever it is displayed. Queued by the replace and again by the settle cron.
	 */
	| {kind: 'personal_replaced'; nameplateId: bigint; ledgerAt?: number}
	/** A personal banner was deleted: every wearer, then its picture retired and its slot emptied (its id kept). */
	| {kind: 'personal_deleted'; nameplateId: bigint; ledgerAt?: number}
	/** A community changed whether it displays personal banners: its wearers' updates are sent again (no member write). */
	| {kind: 'personal_display_changed'; guildId: bigint; ledgerAt?: number}
	/**
	 * A community changed whether it shows flag banners (`HIDE_FLAGS`, flag banners): the updates of its members who
	 * wear one are sent again (no member write). On the same ledger as the personal jobs.
	 */
	| {kind: 'flag_display_changed'; guildId: bigint; ledgerAt?: number}
	/**
	 * A community changed whether it shows banners of other communities (`HIDE_EXTERNAL_NAMEPLATES`, #1541): the
	 * updates of its members who wear one are sent again (no member write). On the same ledger.
	 */
	| {kind: 'external_display_changed'; guildId: bigint; ledgerAt?: number}
	/**
	 * A community kept its banners inside it (`NO_WEAR_ELSEWHERE`, #1541): each of its banners comes off every
	 * membership in another community. On the same ledger.
	 */
	| {kind: 'wear_elsewhere_disabled'; guildId: bigint; ledgerAt?: number};

/**
 * The personal banner jobs. Their payloads carry a banner id or a community id, never a user (personal banners plan,
 * lesson b), and each is on the ledger (`personal_nameplate:jobs`) until it finishes. `ledgerAt` is the ledger score
 * written when this copy was queued: one entry stands for every copy of a job, so a copy takes it off only while it
 * still has that score, never after a later copy (a second flip, the settle pass, the cron) has been recorded.
 */
export type PersonalClearJob = Extract<
	ClearJob,
	{
		kind:
			| 'personal_replaced'
			| 'personal_deleted'
			| 'personal_display_changed'
			| 'flag_display_changed'
			| 'external_display_changed'
			| 'wear_elsewhere_disabled';
	}
>;

interface Membership {
	guildId: bigint;
	userId: bigint;
}

/** Whether the member wears, in community `guildId`, a banner of another community (not the instance's). */
export function wearsForeignCommunityBanner(
	member: Pick<GuildMember, 'nameplateId' | 'nameplateSourceGuildId'>,
	guildId: bigint,
): boolean {
	const source = member.nameplateSourceGuildId;
	return member.nameplateId != null && source != null && source !== INSTANCE_SCOPE && source !== guildId;
}

/** Which worn item a member write takes off, if the member still wears it. */
export type WornMatch = {nameplateId: bigint} | {fontId: bigint} | {sourceGuildId: bigint};

/** `cleared` dispatched one `GUILD_MEMBER_UPDATE`; the others wrote nothing to the member row. */
export type ClearOutcome = 'cleared' | 'not_worn' | 'not_member';

/**
 * What a personal replace job did for one membership: `sent` dispatched one `GUILD_MEMBER_UPDATE`; `not_displayed`
 * found the banner worn but not shown there (hidden, blocked, or not the owner's to show), so viewers' fallback is
 * unchanged; `not_worn` and `not_member` removed the stale wearer index row.
 */
export type ResendOutcome = 'sent' | 'not_displayed' | 'not_worn' | 'not_member';

/**
 * What a display switch walk did for one community wearer index row: `sent` dispatched one `GUILD_MEMBER_UPDATE`
 * (personal banner or fallback, as the community's flag is now); `not_worn` and `not_member` removed the stale row.
 */
export type DisplayOutcome = 'sent' | 'not_worn' | 'not_member';

/** What a flag display walk did for one member: `sent` dispatched one `GUILD_MEMBER_UPDATE`; the others wrote nothing. */
export type FlagDisplayOutcome = 'sent' | 'not_worn' | 'not_member';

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
	/**
	 * Takes a community banner from `sourceGuildId` off the user's standing "Use in all communities" choice
	 * (charles/fluxer-native#1541), so communities joined later do not wear it either. Optional: fakes in tests omit it.
	 */
	clearDefault?(userId: UserID, match: {sourceGuildId: bigint}): Promise<void>;
}

/** The personal banner side of the member writes (`CosmeticsService` in production). */
export interface PersonalCosmeticsClearer {
	/**
	 * Reads the banner's by-id row from the table, never from a cache, and primes this process's cache with it
	 * (forgets it when there is no personal row), so the updates a replace job builds carry the current picture.
	 */
	refreshPersonalNameplate(nameplateId: bigint): Promise<void>;
	/** Re-sends one membership's member update if it still wears `nameplateId` and it is displayed there. */
	resendPersonal(
		guildId: bigint,
		userId: bigint,
		nameplateId: bigint,
		requestCache?: RequestCache,
	): Promise<ResendOutcome>;
	/**
	 * The display switch's member update (`personal_display_changed`): re-sends one membership's member update, built
	 * with the community's flag as it is at that moment, if it still wears a personal banner there. `nameplateId` is
	 * what the community wearer index row names. Writes no member row.
	 */
	resendDisplay(
		guildId: bigint,
		userId: bigint,
		nameplateId: bigint,
		requestCache?: RequestCache,
	): Promise<DisplayOutcome>;
	/**
	 * The flag display switch's member update (`flag_display_changed`): re-sends one membership's member update, built
	 * with the community's `HIDE_FLAGS` as it is at that moment, if it still wears a flag banner there.
	 */
	resendFlagDisplay(guildId: bigint, userId: bigint, requestCache?: RequestCache): Promise<FlagDisplayOutcome>;
	/**
	 * The external banner display switch's member update (`external_display_changed`): re-sends one membership's
	 * member update, built with the community's switch as it is at that moment, if it still wears another community's
	 * banner there. Optional: fakes in tests omit it.
	 */
	resendExternalDisplay?(guildId: bigint, userId: bigint, requestCache?: RequestCache): Promise<FlagDisplayOutcome>;
	/** Whether the banner's slot is still being deleted (a late copy of a finished delete job finds it is not). */
	personalDeletionPending(nameplateId: bigint): Promise<boolean>;
	/** The end of a personal deletion: the picture retired, the slot emptied, both rows kept. Idempotent. */
	finishPersonalNameplateDeletion(nameplateId: bigint): Promise<void>;
}

/** What the personal jobs need besides the member writes. */
export interface PersonalCleanupDeps {
	members: PersonalCosmeticsClearer;
	/** The job ledger: a finished job's entry is removed, so the cron does not queue it again. */
	ledger: Pick<PersonalRetirement, 'ledgerDone'>;
	/** The community wearer index the display switch walk pages (`personal_display_changed`). */
	guildWearers: Pick<PersonalNameplateRepository, 'listGuildWearers'>;
	/**
	 * The community's members, in pages (`flag_display_changed`). Flag banners have no wearer index (one nullable
	 * column, no table), so the walk reads every member row once and re-sends those wearing a flag.
	 */
	guildMembers: Pick<GuildRepository, 'listMembersPaginated'>;
}

export interface CosmeticsCleanupDeps {
	nameplates: Pick<NameplateRepository, 'listWearers' | 'listWearersInGuild'> &
		Partial<Pick<NameplateRepository, 'listByGuild'>>;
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
	/** The personal banner jobs; a personal job given to a cleanup without them fails (and the worker retries). */
	personal?: PersonalCleanupDeps;
}

const Snowflake = z
	.string()
	.regex(/^\d{1,20}$/)
	.transform((value) => BigInt(value));

/** A ledger score (milliseconds) as a decimal string. */
const LedgerScore = z
	.string()
	.regex(/^\d{1,16}$/)
	.transform((value) => Number(value));

const ClearJobPayload = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('source_left'), userId: Snowflake, sourceGuildId: Snowflake}),
	z.object({kind: z.literal('nameplate_deleted'), nameplateId: Snowflake}),
	z.object({kind: z.literal('blocked'), guildId: Snowflake, nameplateId: Snowflake}),
	z.object({kind: z.literal('font_deleted'), fontId: Snowflake}),
	z.object({kind: z.literal('personal_replaced'), nameplateId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('personal_deleted'), nameplateId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('personal_display_changed'), guildId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('flag_display_changed'), guildId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('external_display_changed'), guildId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('wear_elsewhere_disabled'), guildId: Snowflake, ledgerAt: LedgerScore.optional()}),
]);

/** The job as a worker payload: ids as decimal strings. */
export function clearJobToPayload(job: ClearJob): Record<string, string> {
	const payload: Record<string, string> = {};
	for (const [key, value] of Object.entries(job)) {
		if (value !== undefined) payload[key] = String(value);
	}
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
				const result = await this.walk((after) => this.deps.fonts.listWearers(job.fontId, after, CLEAR_BATCH_SIZE), {
					fontId: job.fontId,
				});
				// Only once nobody wears it: the file, then the row.
				await this.deps.finishFontDeletion(job.fontId);
				return result;
			}
			case 'personal_replaced':
			case 'personal_deleted':
			case 'personal_display_changed':
			case 'flag_display_changed':
			case 'external_display_changed':
			case 'wear_elsewhere_disabled':
				return this.runPersonal(job);
		}
	}

	/**
	 * A personal job, then its ledger entry removed (only once it finished: a failed job stays due again), and only if
	 * no later copy of the job was recorded meanwhile (`ledgerAt`): that copy may still be lost.
	 */
	private async runPersonal(job: PersonalClearJob): Promise<ClearResult> {
		const personal = this.deps.personal;
		if (!personal) throw new Error(`No personal banner cleanup for ${job.kind}`);
		let result: ClearResult;
		switch (job.kind) {
			case 'personal_replaced': {
				// The fresh row first: every update this job builds names the picture current now.
				await personal.members.refreshPersonalNameplate(job.nameplateId);
				result = await this.walkWith(
					(after) => this.deps.nameplates.listWearers(job.nameplateId, after, CLEAR_BATCH_SIZE),
					async (memberships, requestCache) => {
						const outcomes = await mapWithConcurrency(memberships, CLEAR_CONCURRENCY, (entry) =>
							personal.members.resendPersonal(entry.guildId, entry.userId, job.nameplateId, requestCache),
						);
						return outcomes.filter((outcome) => outcome === 'sent').length;
					},
				);
				await personal.ledger.ledgerDone(PersonalLedger.replaced(job.nameplateId), job.ledgerAt);
				break;
			}
			case 'personal_deleted': {
				// A late copy of a delete whose slot was emptied (and maybe used again) since: nothing to clear. Checked
				// before every page, not only at the start: a copy running alongside the one that emptied the slot stops
				// once the slot is reused, rather than walk on and take the new banner off its wearers.
				let stopped = false;
				result = await this.walk(
					async (after) => {
						if (!(await personal.members.personalDeletionPending(job.nameplateId))) {
							stopped = true;
							return [];
						}
						return this.deps.nameplates.listWearers(job.nameplateId, after, CLEAR_BATCH_SIZE);
					},
					{nameplateId: job.nameplateId},
				);
				// Only once nobody wears it: the picture retired (the cron deletes it, checked), the slot emptied.
				if (!stopped) await personal.members.finishPersonalNameplateDeletion(job.nameplateId);
				await personal.ledger.ledgerDone(PersonalLedger.deleted(job.nameplateId), job.ledgerAt);
				break;
			}
			case 'personal_display_changed': {
				// The community's wearer index, once, with a cursor; each wearer's update is built with the flag as it
				// is when it is sent, so a flip back while this runs is harmless (its own job follows).
				const guildId = createGuildID(job.guildId);
				result = await this.walkRows(
					(after) =>
						personal.guildWearers.listGuildWearers(
							guildId,
							after ? createUserID(after.user_id) : undefined,
							CLEAR_BATCH_SIZE,
						),
					async (rows, requestCache) => {
						const outcomes = await mapWithConcurrency(rows, CLEAR_CONCURRENCY, (row) =>
							personal.members.resendDisplay(row.guild_id, row.user_id, row.nameplate_id, requestCache),
						);
						return outcomes.filter((outcome) => outcome === 'sent').length;
					},
				);
				await personal.ledger.ledgerDone(PersonalLedger.display(job.guildId), job.ledgerAt);
				break;
			}
			case 'flag_display_changed': {
				// Every member row of the community, once, with a cursor; only flag wearers are sent, each built with
				// HIDE_FLAGS as it is when sent, so a flip back while this runs is harmless (its own job follows).
				const guildId = createGuildID(job.guildId);
				result = {batches: 0, cleared: 0};
				let after: UserID | undefined;
				for (;;) {
					const members = await personal.guildMembers.listMembersPaginated(guildId, CLEAR_BATCH_SIZE, after);
					if (members.length === 0) break;
					const wearers = members.filter((member) => member.flagBanner != null);
					if (wearers.length > 0) {
						result.batches++;
						const memberships = wearers.map((member) => ({guildId: job.guildId, userId: BigInt(member.userId)}));
						const requestCache = await this.batchCache(memberships);
						const outcomes = await mapWithConcurrency(memberships, CLEAR_CONCURRENCY, (entry) =>
							personal.members.resendFlagDisplay(entry.guildId, entry.userId, requestCache),
						);
						result.cleared += outcomes.filter((outcome) => outcome === 'sent').length;
					}
					if (members.length < CLEAR_BATCH_SIZE) break;
					after = members[members.length - 1]!.userId;
				}
				await personal.ledger.ledgerDone(PersonalLedger.flagDisplay(job.guildId), job.ledgerAt);
				break;
			}
			case 'external_display_changed': {
				// Every member row of the community, once, with a cursor, as the flag walk; only wearers of another
				// community's banner are sent, each built with the switch as it is when sent.
				const resend = personal.members.resendExternalDisplay?.bind(personal.members);
				if (!resend) throw new Error('No external banner display resend');
				const guildId = createGuildID(job.guildId);
				result = {batches: 0, cleared: 0};
				let after: UserID | undefined;
				for (;;) {
					const members = await personal.guildMembers.listMembersPaginated(guildId, CLEAR_BATCH_SIZE, after);
					if (members.length === 0) break;
					const wearers = members.filter((member) => wearsForeignCommunityBanner(member, job.guildId));
					if (wearers.length > 0) {
						result.batches++;
						const memberships = wearers.map((member) => ({guildId: job.guildId, userId: BigInt(member.userId)}));
						const requestCache = await this.batchCache(memberships);
						const outcomes = await mapWithConcurrency(memberships, CLEAR_CONCURRENCY, (entry) =>
							resend(entry.guildId, entry.userId, requestCache),
						);
						result.cleared += outcomes.filter((outcome) => outcome === 'sent').length;
					}
					if (members.length < CLEAR_BATCH_SIZE) break;
					after = members[members.length - 1]!.userId;
				}
				await personal.ledger.ledgerDone(PersonalLedger.externalDisplay(job.guildId), job.ledgerAt);
				break;
			}
			case 'wear_elsewhere_disabled': {
				result = await this.clearWornElsewhere(job.guildId);
				await personal.ledger.ledgerDone(PersonalLedger.wearElsewhere(job.guildId), job.ledgerAt);
				break;
			}
		}
		return result;
	}

	/** Pages wearer-index rows with a cursor and clears each page as one batch. */
	private async walk(
		page: (after: WearerKey | undefined) => Promise<Array<WearerKey>>,
		match: WornMatch,
	): Promise<ClearResult> {
		return this.walkWith(page, (memberships, requestCache) => this.clearBatch(memberships, match, requestCache));
	}

	/**
	 * Pages wearer-index rows with a cursor and hands each page to `batch` as one batch, with the batch's users
	 * loaded into its request cache; `batch` answers how many updates it dispatched.
	 */
	private async walkWith(
		page: (after: WearerKey | undefined) => Promise<Array<WearerKey>>,
		batch: (memberships: Array<Membership>, requestCache: RequestCache) => Promise<number>,
	): Promise<ClearResult> {
		return this.walkRows(page, (rows, requestCache) =>
			batch(
				rows.map((row) => ({guildId: row.guild_id, userId: row.user_id})),
				requestCache,
			),
		);
	}

	/** `walkWith`, handing each page's rows as the index read them. */
	private async walkRows<Row extends WearerKey>(
		page: (after: WearerKey | undefined) => Promise<Array<Row>>,
		batch: (rows: Array<Row>, requestCache: RequestCache) => Promise<number>,
	): Promise<ClearResult> {
		const result: ClearResult = {batches: 0, cleared: 0};
		let after: WearerKey | undefined;
		for (;;) {
			const rows = await page(after);
			if (rows.length === 0) break;
			result.batches++;
			const memberships = rows.map((row) => ({guildId: row.guild_id, userId: row.user_id}));
			result.cleared += await batch(rows, await this.batchCache(memberships));
			if (rows.length < CLEAR_BATCH_SIZE) break;
			const last = rows[rows.length - 1]!;
			after = {guild_id: last.guild_id, user_id: last.user_id};
		}
		return result;
	}

	/**
	 * `wear_elsewhere_disabled`: each banner of the community (at most its `max_guild_nameplates`), its wearer index
	 * walked once with a cursor, every membership in another community cleared. Nothing when the switch was turned
	 * back off before the job ran (members may wear the banners elsewhere again).
	 */
	private async clearWornElsewhere(sourceGuildId: bigint): Promise<ClearResult> {
		const result: ClearResult = {batches: 0, cleared: 0};
		const source = await this.deps.guildRepository.findUnique(createGuildID(sourceGuildId));
		if (!source || (source.nameplateFlags & NAMEPLATE_FLAGS.NO_WEAR_ELSEWHERE) === 0) return result;
		const listByGuild = this.deps.nameplates.listByGuild?.bind(this.deps.nameplates);
		if (!listByGuild) throw new Error('No community banner list');
		for (const banner of await listByGuild(sourceGuildId)) {
			const walked = await this.walkWith(
				(after) => this.deps.nameplates.listWearers(banner.nameplate_id, after, CLEAR_BATCH_SIZE),
				(memberships, requestCache) =>
					this.clearBatch(
						// Filtered here, never in the page: a short page would end the walk early.
						memberships.filter((entry) => entry.guildId !== sourceGuildId),
						{nameplateId: banner.nameplate_id},
						requestCache,
					),
			);
			result.batches += walked.batches;
			result.cleared += walked.cleared;
		}
		return result;
	}

	/** Every membership of the user whose banner came from the community they left. */
	private async clearSourceLeft(userId: bigint, sourceGuildId: bigint): Promise<ClearResult> {
		const result: ClearResult = {batches: 0, cleared: 0};
		const user = createUserID(userId);
		// Back in the source community before the job ran: they may wear its banners again.
		if (await this.deps.guildRepository.getMember(createGuildID(sourceGuildId), user)) return result;
		// The standing choice first: a community joined while this walk runs must not put the banner back on.
		await this.deps.members.clearDefault?.(user, {sourceGuildId});
		const guildIds = await this.deps.userGuildIds(user);
		for (let start = 0; start < guildIds.length; start += CLEAR_BATCH_SIZE) {
			const slice = guildIds.slice(start, start + CLEAR_BATCH_SIZE);
			result.batches++;
			const memberships = slice.map((guildId) => ({guildId, userId}));
			result.cleared += await this.clearBatch(memberships, {sourceGuildId}, await this.batchCache(memberships));
		}
		// And once more after the walk: a "set everywhere" whose wear check passed before the leave may have recorded
		// the default again since the first clear (its job is refused everywhere: the source is left). Not when the
		// user is back in the source by now, where a new choice of its banner is theirs to keep.
		if (!(await this.deps.guildRepository.getMember(createGuildID(sourceGuildId), user))) {
			await this.deps.members.clearDefault?.(user, {sourceGuildId});
		}
		return result;
	}

	/** A request cache for one batch, its users loaded with one read for the member updates. */
	private async batchCache(memberships: Array<Membership>): Promise<RequestCache> {
		const requestCache = createRequestCache();
		await this.deps.prefetchUsers([...new Set(memberships.map((entry) => createUserID(entry.userId)))], requestCache);
		return requestCache;
	}

	private async clearBatch(
		memberships: Array<Membership>,
		match: WornMatch,
		requestCache: RequestCache,
	): Promise<number> {
		const outcomes = await mapWithConcurrency(memberships, CLEAR_CONCURRENCY, (entry) =>
			this.deps.members.clearWornCosmetics(entry.guildId, entry.userId, match, requestCache),
		);
		return outcomes.filter((outcome) => outcome === 'cleared').length;
	}
}
