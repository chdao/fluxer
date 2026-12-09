// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {withRetryingLock} from '@app/api/channel/utils/RetryingLock';
import type {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {
	type ClearOutcome,
	type DisplayOutcome,
	enqueueClear,
	type FlagDisplayOutcome,
	type PersonalCosmeticsClearer,
	type ResendOutcome,
	type WornMatch,
	wearsForeignCommunityBanner,
} from '@app/api/cosmetics/CosmeticsCleanup';
import type {CosmeticsDefaultRepository} from '@app/api/cosmetics/CosmeticsDefaultRepository';
import {
	cosmeticsDefaultLockKey,
	type DefaultUpdate,
	defaultIsEmpty,
	mergeDefault,
} from '@app/api/cosmetics/CosmeticsDefaults';
import {
	type ApplyEverywhereJob,
	type ApplyEverywhereResult,
	type ChosenFields,
	EVERYWHERE_CONCURRENCY,
	type EverywhereChoice,
	type EverywhereJobChoice,
	type EverywhereState,
	type EverywhereWriteOutcome,
	enqueueApplyEverywhere,
	everywhereChoiceChanges,
	fieldsOfChoice,
	liveEverywhereChoice,
	recordEverywhereRequest,
	supersedeEverywhereInGuild,
} from '@app/api/cosmetics/CosmeticsEverywhere';
import {
	mapCosmeticFontToResponse,
	mapNameplateToResponse,
	serializeNameplateForAudit,
} from '@app/api/cosmetics/CosmeticsMappers';
import {userMayWearFlagBanner} from '@app/api/cosmetics/FlagBannerAvailability';
import {resolveMemberCosmetics, userMayWearCosmetics} from '@app/api/cosmetics/MemberCosmeticsView';
import type {NameplateImageService, PreparedNameplate} from '@app/api/cosmetics/NameplateImageService';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {forgetPersonalById, primePersonalById} from '@app/api/cosmetics/PersonalNameplateCache';
import type {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {personalPresetsOf, userMayChoosePreset} from '@app/api/cosmetics/PersonalPresets';
import type {PersonalRetirement} from '@app/api/cosmetics/PersonalRetirement';
import {userMayWearPresetBanner} from '@app/api/cosmetics/PresetBannerAvailability';
import {
	type CosmeticsChoice,
	refusesFlagAndPreset,
	WearCheck,
	type WearError,
	type WearOutcome,
} from '@app/api/cosmetics/WearCheck';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildMemberRow} from '@app/api/database/types/GuildTypes';
import {mapGuildMemberToResponse} from '@app/api/guild/GuildModel';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {ContentHelpers} from '@app/api/guild/services/content/ContentHelpers';
import {resolveGuildLimit} from '@app/api/guild/services/content/ExpressionHelpers';
import {getGuildAuth} from '@app/api/guild/services/GuildMfaEnforcement';
import {GuildMemberEventService} from '@app/api/guild/services/member/GuildMemberEventService';
import {
	type GuildMemberRoleWriteLocks,
	withGuildMemberRoleWriteLock,
} from '@app/api/guild/services/member/GuildMemberRoleWriteLock';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import type {UserCacheService} from '@app/api/infrastructure/UserCacheService';
import {Logger} from '@app/api/Logger';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {resolveLimitSafe} from '@app/api/limits/LimitConfigUtils';
import {createLimitMatchContext} from '@app/api/limits/LimitMatchContextBuilder';
import {createRequestCache, type RequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {GuildMember} from '@app/api/models/GuildMember';
import type {User} from '@app/api/models/User';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {mapWithConcurrency} from '@app/api/utils/ConcurrencyUtils';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {
	INSTANCE_SCOPE,
	isFlagBannerCode,
	isPresetBannerCode,
	MAX_GUILD_NAMEPLATES,
	MEMBER_COSMETICS_EVERYWHERE_PER_MINUTE,
	MEMBER_COSMETICS_SAVES_PER_MINUTE,
	NAMEPLATE_FLAGS,
	NAMEPLATE_UPLOAD_MAX_SIZE,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {RateLimitError} from '@fluxer/errors/src/domains/core/RateLimitError';
import {ResourceLockedError} from '@fluxer/errors/src/domains/core/ResourceLockedError';
import {MaxGuildNameplatesError} from '@fluxer/errors/src/domains/cosmetics/MaxGuildNameplatesError';
import {NameplateBlockedInGuildError} from '@fluxer/errors/src/domains/cosmetics/NameplateBlockedInGuildError';
import {UnknownCosmeticFontError} from '@fluxer/errors/src/domains/cosmetics/UnknownCosmeticFontError';
import {UnknownNameplateError} from '@fluxer/errors/src/domains/cosmetics/UnknownNameplateError';
import {UnknownGuildError} from '@fluxer/errors/src/domains/guild/UnknownGuildError';
import {UnknownGuildMemberError} from '@fluxer/errors/src/domains/guild/UnknownGuildMemberError';
import type {
	CosmeticsCatalogueResponse,
	CosmeticsEverywhereResponse,
	MyGuildCosmeticsResponse,
	NameplateBlocklistResponse,
	NameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {IRateLimitService} from '@pkgs/rate_limit/src/IRateLimitService';
import {ms} from 'itty-time';

/**
 * Banner uploads a community accepts per window, all its members together (spec 5.4 "10 per 10 min per guild").
 * The route's own limit (`NAMEPLATE_UPLOAD`) is per user per community; this one stops many accounts from driving
 * the encoder through one community. Counted only for uploads that passed the permission and count checks, so
 * nobody can use up a community's budget without being allowed to upload there.
 */
export const GUILD_NAMEPLATE_UPLOADS = {limit: 10, windowMs: ms('10 minutes')} as const;

/**
 * The per-user limits on wearing, instance limits an admin sets on the limits page, each counted per minute. They
 * are read for the user at each request, so a change applies at once. The route limits of the same routes are
 * only a backstop above any sensible setting.
 */
const MEMBER_COSMETICS_USER_LIMITS = {
	saves: {key: 'member_cosmetics_saves_per_minute', fallback: MEMBER_COSMETICS_SAVES_PER_MINUTE},
	everywhere: {key: 'member_cosmetics_everywhere_per_minute', fallback: MEMBER_COSMETICS_EVERYWHERE_PER_MINUTE},
} as const;
export const MEMBER_COSMETICS_USER_LIMIT_WINDOW_MS = ms('60 seconds');

/** Who asks to wear something, as the controller knows them. */
export interface CosmeticsCaller {
	user: User;
	/**
	 * The key route limits count this request under (`getRateLimitClientId`: per user and per token type), or null
	 * where route limits are not counted (rate limits off, `RATE_LIMIT_BYPASS`). Null skips the per-minute count,
	 * not a limit of 0.
	 */
	rateLimitClientId: string | null;
}

/**
 * How long a banner's `worn_by` count is reused by this process. `GET /guilds/{g}/nameplates` and every
 * `GUILD_NAMEPLATES_UPDATE` count each listed banner's wearers; a write in this process forgets its banner's count.
 */
export const WORN_BY_CACHE_TTL_MS = 30_000;
const WORN_BY_CACHE_MAX_ENTRIES = 4096;

/**
 * Who deletes a community banner:
 * - a member, checked like the soundboard (the creator with `CREATE_EXPRESSIONS`, else `MANAGE_EXPRESSIONS`)
 *   and recorded in the guild audit log;
 * - an instance admin, already authorised by the admin route (ACL `asset:purge`), which records the write
 *   itself through `recordAdminWrite`.
 */
export type Actor = {kind: 'member'; userId: UserID; auditLogReason?: string | null} | {kind: 'admin'; userId: UserID};

/** What wearing and the moderator reset need besides the banner pipeline. */
export interface MemberCosmeticsDeps {
	fonts: CosmeticFontRepository;
	guildRepository: GuildRepository;
	userRepository: UserRepository;
	/** The member write lock that nickname and role updates hold, so no write reverts another. */
	locks: GuildMemberRoleWriteLocks;
	/** Which "set everywhere" request is the latest, per field and per community (see `CosmeticsEverywhere`). */
	everywhere: EverywhereState;
	/** The community-wide upload limit (`GUILD_NAMEPLATE_UPLOADS`) and the per-user wear limits. */
	rateLimit: Pick<IRateLimitService, 'checkLimit'>;
	/**
	 * Personal banners: the slot a "set everywhere" job resolves, and `guild_personal_nameplate_wearers`, kept in
	 * step with the member's `personal_nameplate_id`.
	 */
	personal: Pick<
		PersonalNameplateRepository,
		'getSlot' | 'listSlots' | 'upsertSlot' | 'addGuildWearer' | 'removeGuildWearer'
	>;
	/** The retired pictures set, which only the checked cron deletes from (resolved at use: it lives in the KV). */
	personalRetirement: () => Pick<PersonalRetirement, 'retirePicture'>;
	/** The standing "Use in all communities" choice, worn in memberships made later (charles/fluxer-native#1541). */
	defaults: Pick<CosmeticsDefaultRepository, 'get' | 'put' | 'delete'>;
}

/**
 * Which parts a moderator takes off. `nameplate` takes off **both** banner slots (personal banners spec 5.3), so an
 * old client's "Reset banner" takes off what it saw; `personalNameplate` takes off only the personal one.
 */
export interface CosmeticsResetParts {
	nameplate: boolean;
	nameFont: boolean;
	personalNameplate: boolean;
	/** The member's flag banner in this community (flag banners). */
	flag: boolean;
}

export interface NameplateCreateBody {
	name: string;
	/** The image as a data URI or bare base64. */
	image: string;
}

/**
 * Community banners (spec 5.4): list, create, rename and delete, each change followed by one
 * `GUILD_NAMEPLATES_UPDATE` carrying the community's full list, sent to that community only.
 */
export class CosmeticsService implements PersonalCosmeticsClearer {
	private readonly wearCheck: WearCheck;
	private readonly memberEvents: GuildMemberEventService;
	private readonly wornByCache = new Map<string, {expiresAt: number; count: Promise<number>}>();

	constructor(
		private readonly nameplates: NameplateRepository,
		private readonly nameplateImages: NameplateImageService,
		private readonly gatewayService: IGatewayService,
		private readonly snowflakeService: ISnowflakeService,
		private readonly contentHelpers: ContentHelpers,
		private readonly limitConfigService: LimitConfigService,
		private readonly userCacheService: UserCacheService,
		private readonly members: MemberCosmeticsDeps,
	) {
		this.wearCheck = new WearCheck(
			nameplates,
			members.fonts,
			gatewayService,
			members.guildRepository,
			members.userRepository,
		);
		this.memberEvents = new GuildMemberEventService(gatewayService, userCacheService);
	}

	/** The community's available banners, with their uploader and wearer count. Members only. */
	async listGuildNameplates(guildId: GuildID, viewerId: UserID): Promise<Array<NameplateResponse>> {
		await this.gatewayService.getGuildData({userId: viewerId, guildId});
		return this.buildGuildList(guildId);
	}

	/**
	 * `GET /cosmetics/catalogue`: the available instance banners (without `worn_by` or uploader) and fonts, and
	 * the default community limits. No guild context, so the limits are the instance defaults. `personal_presets` is
	 * the personal preset codes the caller owns (never anyone else's), for the pickers.
	 */
	async getCatalogue(userId: UserID): Promise<CosmeticsCatalogueResponse> {
		const [banners, fonts] = await Promise.all([
			this.nameplates.listByGuild(INSTANCE_SCOPE),
			this.members.fonts.list(),
		]);
		return {
			nameplates: banners.filter((row) => row.available).map((row) => mapNameplateToResponse(row)),
			fonts: fonts.filter((row) => row.available).map(mapCosmeticFontToResponse),
			limits: {
				max_guild_nameplates: resolveGuildLimit(
					this.limitConfigService,
					'max_guild_nameplates',
					MAX_GUILD_NAMEPLATES,
					null,
				),
				upload_max_bytes: resolveGuildLimit(
					this.limitConfigService,
					'nameplate_upload_max_size',
					NAMEPLATE_UPLOAD_MAX_SIZE,
					null,
				),
			},
			personal_presets: personalPresetsOf(userId),
		};
	}

	async createGuildNameplate(
		guildId: GuildID,
		userId: UserID,
		body: NameplateCreateBody,
		auditLogReason?: string | null,
	): Promise<NameplateResponse> {
		contentModerationService.scanText(body.name, this.moderationContext(userId, guildId));
		const guildData = await this.gatewayService.getGuildData({userId, guildId});
		await this.contentHelpers.checkPermission({userId, guildId, permission: Permissions.CREATE_EXPRESSIONS});
		// Only listed banners count: one a failed delete left unavailable is hidden and on its way out.
		const existing = (await this.nameplates.listByGuild(guildId)).filter((row) => row.available);
		const maxNameplates = resolveGuildLimit(
			this.limitConfigService,
			'max_guild_nameplates',
			MAX_GUILD_NAMEPLATES,
			guildData.features,
		);
		if (existing.length >= maxNameplates) {
			throw new MaxGuildNameplatesError(maxNameplates);
		}
		await this.takeGuildUpload(guildId);
		const maxUploadBytes = resolveGuildLimit(
			this.limitConfigService,
			'nameplate_upload_max_size',
			NAMEPLATE_UPLOAD_MAX_SIZE,
			guildData.features,
		);
		const prepared = await this.nameplateImages.prepare(body.image, maxUploadBytes);
		// Counted again and inserted under a per-community lock: two uploads that both passed the check above
		// cannot make a 21st banner.
		const row = await withNameplateCountLock(this.members.locks, guildId, async () => {
			const listed = (await this.nameplates.listByGuild(guildId)).filter((entry) => entry.available);
			if (listed.length >= maxNameplates) throw new MaxGuildNameplatesError(maxNameplates);
			return this.storeNameplate(guildId, userId, body.name, prepared);
		});
		await this.dispatchGuildNameplatesUpdate(guildId);
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId,
			action: AuditLogActionType.NAMEPLATE_CREATE,
			targetId: row.nameplate_id,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(null, serializeNameplateForAudit(row)),
		});
		return this.mapWithExtras(row);
	}

	/** Uploads a prepared banner's media and writes its rows; the media is removed again if the rows fail. */
	private async storeNameplate(
		guildId: bigint,
		userId: bigint,
		name: string,
		prepared: PreparedNameplate,
	): Promise<NameplateRow> {
		const nameplateId = await this.snowflakeService.generate();
		await this.nameplateImages.upload(nameplateId, prepared);
		const row: NameplateRow = {
			guild_id: guildId,
			nameplate_id: nameplateId,
			name,
			hash: prepared.hash,
			animated: prepared.animated,
			size_bytes: prepared.sizeBytes,
			creator_id: userId,
			created_at: new Date(),
			available: true,
			version: 1,
		};
		try {
			await this.nameplates.create(row);
		} catch (error) {
			Logger.error(
				{error, guildId: guildId.toString(), nameplateId: nameplateId.toString()},
				'Failed to persist nameplate; removing its media',
			);
			await this.nameplateImages.deleteMedia(nameplateId, prepared.hash).catch(() => {});
			throw error;
		}
		return row;
	}

	/** Renames a banner; its image never changes (spec 5.1). */
	async renameGuildNameplate(
		guildId: GuildID,
		id: bigint,
		userId: UserID,
		name: string,
		auditLogReason?: string | null,
	): Promise<NameplateResponse> {
		contentModerationService.scanText(name, this.moderationContext(userId, guildId));
		await this.gatewayService.getGuildData({userId, guildId});
		const current = await this.requireAvailable(guildId, id);
		await this.contentHelpers.checkModifyExpressionPermission({
			userId,
			guildId,
			creatorId: createUserID(current.creator_id),
		});
		const renamed = await this.nameplates.rename(guildId, id, name);
		if (!renamed) throw new UnknownNameplateError();
		await this.dispatchGuildNameplatesUpdate(guildId);
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId,
			action: AuditLogActionType.NAMEPLATE_UPDATE,
			targetId: id,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(
				serializeNameplateForAudit(current),
				serializeNameplateForAudit(renamed),
			),
		});
		return this.mapWithExtras(renamed);
	}

	/**
	 * Deletes a banner: it is first marked unavailable so no new wear passes the check and the community's list
	 * drops it, then a clearing job (spec 5.6) clears every wearer and only then deletes the media and the rows
	 * (`finishNameplateDeletion`). A row already marked unavailable is a delete that failed partway, so it is
	 * accepted here and the retry enqueues the job again.
	 */
	async deleteGuildNameplate(guildId: GuildID, id: bigint, actor: Actor): Promise<void> {
		let current: NameplateRow;
		if (actor.kind === 'member') {
			await this.gatewayService.getGuildData({userId: actor.userId, guildId});
			current = await this.requireExisting(guildId, id);
			await this.contentHelpers.checkModifyExpressionPermission({
				userId: actor.userId,
				guildId,
				creatorId: createUserID(current.creator_id),
			});
		} else {
			current = await this.requireExisting(guildId, id);
		}
		await this.nameplates.markUnavailable(guildId, id);
		// The clearing job takes the banner off every wearer, then deletes its media and its rows.
		await enqueueClear({kind: 'nameplate_deleted', nameplateId: id});
		await this.dispatchGuildNameplatesUpdate(guildId);
		if (actor.kind === 'member') {
			await this.contentHelpers.guildAuditLogService.record({
				guildId,
				userId: actor.userId,
				action: AuditLogActionType.NAMEPLATE_DELETE,
				targetId: id,
				auditLogReason: actor.auditLogReason ?? null,
				changes: this.contentHelpers.guildAuditLogService.computeChanges(serializeNameplateForAudit(current), null),
			});
		}
	}

	/** Sends the community's full banner list to that community, and to no one else. */
	async dispatchGuildNameplatesUpdate(guildId: GuildID): Promise<void> {
		const nameplates = await this.buildGuildList(guildId);
		await this.gatewayService.dispatchGuild({
			guildId,
			event: 'GUILD_NAMEPLATES_UPDATE',
			data: {guild_id: guildId.toString(), nameplates},
		});
	}

	/** One accepted upload from the community's shared budget, or a 429 like the route limits answer. */
	private async takeGuildUpload(guildId: GuildID): Promise<void> {
		const result = await this.members.rateLimit.checkLimit({
			identifier: `nameplate_upload:guild:${guildId}`,
			maxAttempts: GUILD_NAMEPLATE_UPLOADS.limit,
			windowMs: GUILD_NAMEPLATE_UPLOADS.windowMs,
		});
		if (result.allowed) return;
		throw new RateLimitError({
			retryAfter: result.retryAfter,
			retryAfterDecimal: result.retryAfterDecimal,
			limit: result.limit,
			resetTime: result.resetTime,
			resetAfterDecimal: result.resetAfterDecimal,
			scope: 'shared',
		});
	}

	/**
	 * One use from the caller's per-minute budget (`MEMBER_COSMETICS_USER_LIMITS`), or the 429 a route limit answers
	 * (`RATE_LIMITED`, `retry_after`, `Retry-After`, `X-RateLimit-*`). A refused request is not counted. A limit of 0
	 * turns the action off for that user, answered like `feature_member_cosmetics` 0.
	 */
	private async takeUserLimit(kind: keyof typeof MEMBER_COSMETICS_USER_LIMITS, caller: CosmeticsCaller): Promise<void> {
		const {key, fallback} = MEMBER_COSMETICS_USER_LIMITS[kind];
		const maxAttempts = Math.floor(
			resolveLimitSafe(
				this.limitConfigService.getConfigSnapshot(),
				createLimitMatchContext({user: caller.user}),
				key,
				fallback,
			),
		);
		if (maxAttempts < 1) throw new MissingPermissionsError();
		if (caller.rateLimitClientId === null) return;
		const result = await this.members.rateLimit.checkLimit({
			identifier: `member_cosmetics_${kind}:${caller.rateLimitClientId}`,
			maxAttempts,
			windowMs: MEMBER_COSMETICS_USER_LIMIT_WINDOW_MS,
		});
		if (result.allowed) return;
		throw new RateLimitError({
			retryAfter: result.retryAfter,
			retryAfterDecimal: result.retryAfterDecimal,
			limit: result.limit,
			resetTime: result.resetTime,
			resetAfterDecimal: result.resetAfterDecimal,
			scope: 'user',
		});
	}

	/**
	 * A banner's wearer count, reused for `WORN_BY_CACHE_TTL_MS`; a member write in this process forgets it. Personal
	 * banners' `worn_in_count` reads it too.
	 */
	countWearersCached(nameplateId: bigint): Promise<number> {
		const key = nameplateId.toString();
		const now = Date.now();
		const cached = this.wornByCache.get(key);
		if (cached && cached.expiresAt > now) return cached.count;
		if (this.wornByCache.size >= WORN_BY_CACHE_MAX_ENTRIES) this.wornByCache.clear();
		const count = this.nameplates.countWearers(nameplateId).catch((error: unknown) => {
			this.wornByCache.delete(key);
			throw error;
		});
		this.wornByCache.set(key, {expiresAt: now + WORN_BY_CACHE_TTL_MS, count});
		return count;
	}

	private forgetWornBy(nameplateId: bigint | null | undefined): void {
		if (nameplateId != null) this.wornByCache.delete(nameplateId.toString());
	}

	private async buildGuildList(guildId: GuildID): Promise<Array<NameplateResponse>> {
		const rows = (await this.nameplates.listByGuild(guildId)).filter((row) => row.available);
		const creatorIds = [...new Set(rows.map((row) => createUserID(row.creator_id)))];
		const [users, wornBy] = await Promise.all([
			this.userCacheService.getUserPartialResponses(creatorIds, createRequestCache()),
			Promise.all(rows.map((row) => this.countWearersCached(row.nameplate_id))),
		]);
		return rows.map((row, index) =>
			mapNameplateToResponse(row, {user: users.get(createUserID(row.creator_id)), wornBy: wornBy[index]}),
		);
	}

	private async mapWithExtras(row: NameplateRow): Promise<NameplateResponse> {
		const creatorId = createUserID(row.creator_id);
		const [users, wornBy] = await Promise.all([
			this.userCacheService.getUserPartialResponses([creatorId], createRequestCache()),
			this.nameplates.countWearers(row.nameplate_id),
		]);
		return mapNameplateToResponse(row, {user: users.get(creatorId), wornBy});
	}

	private async requireAvailable(guildId: GuildID, id: bigint): Promise<NameplateRow> {
		const row = await this.nameplates.get(guildId, id);
		if (!row?.available) throw new UnknownNameplateError();
		return row;
	}

	/** The row in this community, available or not (a half-finished delete leaves it unavailable). */
	private async requireExisting(guildId: GuildID, id: bigint): Promise<NameplateRow> {
		const row = await this.nameplates.get(guildId, id);
		if (!row) throw new UnknownNameplateError();
		return row;
	}

	/**
	 * `GET /guilds/{g}/members/@me/cosmetics` (personal banners spec 5.3): the caller's own choices here, which the
	 * member object cannot show (it shows only what is displayed). `personal_displayed` is whether a personal banner
	 * is displayed here: the community's `HIDE_PERSONAL_NAMEPLATES` is clear and, when one is chosen, it passes the
	 * checks viewers' payloads apply (owner, limit, blocklist, availability). `flag_displayed` is whether a flag
	 * banner is: the community's `HIDE_FLAGS` is clear and both `feature_member_cosmetics` and `feature_flag_banners`
	 * are on for the caller. `preset` is the stored preset banner code (null when none, or one no longer listed), and
	 * `preset_displayed` whether one is shown: `feature_member_cosmetics` and `feature_preset_banners` both on for the
	 * caller (no community switch). `personal_presets` is the personal preset codes the caller owns, so the picker
	 * shows them (never anyone else's). Members only.
	 */
	async getMyGuildCosmetics(guildId: GuildID, userId: UserID): Promise<MyGuildCosmeticsResponse> {
		await this.gatewayService.getGuildData({userId, guildId});
		const [member, guild] = await Promise.all([
			this.members.guildRepository.getMember(guildId, userId),
			this.members.guildRepository.findUnique(guildId),
		]);
		if (!guild) throw new UnknownGuildError();
		if (!member) throw new UnknownGuildMemberError();
		// Shown only where payloads would carry it: member cosmetics and flag banners both on for the caller.
		const caller = await this.members.userRepository.findUnique(userId);
		const flagDisplayed =
			(guild.nameplateFlags & NAMEPLATE_FLAGS.HIDE_FLAGS) === 0 &&
			userMayWearCosmetics(caller) &&
			userMayWearFlagBanner(caller);
		const presetDisplayed = userMayWearCosmetics(caller) && userMayWearPresetBanner(caller);
		let displayed = (guild.nameplateFlags & NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES) === 0;
		if (displayed && member.personalNameplateId != null) {
			const cosmetics = await resolveMemberCosmetics(member, createRequestCache(), guild);
			displayed = cosmetics?.nameplate?.personal === true;
		}
		return {
			nameplate_id: member.nameplateId?.toString() ?? null,
			personal_nameplate_id: member.personalNameplateId?.toString() ?? null,
			name_font_id: member.nameFontId?.toString() ?? null,
			personal_displayed: displayed,
			flag: isFlagBannerCode(member.flagBanner) ? member.flagBanner : null,
			flag_displayed: flagDisplayed,
			preset: isPresetBannerCode(member.presetBanner) ? member.presetBanner : null,
			preset_displayed: presetDisplayed,
			personal_presets: personalPresetsOf(userId),
		};
	}

	/** The wear check (spec 5.4 steps 1-5) for one target community. */
	async checkWear(userId: bigint, targetGuildId: bigint, choice: CosmeticsChoice): Promise<WearOutcome> {
		return this.wearCheck.checkWear(userId, targetGuildId, choice);
	}

	/**
	 * `PUT /guilds/{g}/members/@me/cosmetics`: checks the choice, then wears it in that community. After the membership
	 * check, each save counts toward the user's `member_cosmetics_saves_per_minute` before the choice is checked or
	 * anything is written. A choice with both a flag and a preset code is refused first, as an invalid body.
	 */
	async updateMyCosmetics(
		guildId: GuildID,
		caller: CosmeticsCaller,
		choice: CosmeticsChoice,
	): Promise<GuildMemberResponse> {
		const userId = caller.user.id;
		if (refusesFlagAndPreset(choice)) throw wearError('FLAG_AND_PRESET');
		// Membership of the target community: a non-member gets UNKNOWN_GUILD, as for every guild route.
		await this.gatewayService.getGuildData({userId, guildId});
		await this.takeUserLimit('saves', caller);
		const outcome = await this.wearCheck.checkWear(userId, guildId, choice);
		if (!outcome.ok) throw wearError(outcome.error);
		return this.applyCosmetics(userId, guildId, choice, outcome);
	}

	/**
	 * Writes a checked choice to the member row and the wearer indexes, then dispatches `GUILD_MEMBER_UPDATE`.
	 * A wearer row is added before the member row is written and removed after, so a clearing job that walks
	 * the indexes never misses a wearer. The wear is checked again once the wearer index lists it, as the "set
	 * everywhere" job does: a deletion or block whose clearing job walked the index between the first check and
	 * that index write would otherwise never see this wear (charles/fluxer-native#1453). It is then refused with
	 * the second check's error, and nothing is written.
	 */
	async applyCosmetics(
		userId: bigint,
		guildId: bigint,
		choice: CosmeticsChoice,
		outcome: WearOutcome,
	): Promise<GuildMemberResponse> {
		if (!outcome.ok) throw wearError(outcome.error);
		let refusal: WearError | null = null;
		const {member, refused} = await this.writeMemberCosmetics(
			createGuildID(guildId),
			createUserID(userId),
			chosenColumns(choice, outcome),
			fieldsOfChoice(choice),
			async () => {
				const again = await this.wearCheck.checkWear(userId, guildId, choice);
				if (!again.ok) refusal = again.error;
				return again.ok;
			},
		);
		if (refused) throw wearError(refusal ?? 'UNKNOWN_NAMEPLATE');
		return mapGuildMemberToResponse(member, this.userCacheService, createRequestCache());
	}

	/** `GET /guilds/{g}/nameplate-blocklist`: the banners this community refuses. Needs `MANAGE_GUILD`. */
	async getNameplateBlocklist(guildId: GuildID, userId: UserID): Promise<NameplateBlocklistResponse> {
		await this.gatewayService.getGuildData({userId, guildId});
		await this.contentHelpers.checkPermission({userId, guildId, permission: Permissions.MANAGE_GUILD});
		const guild = await this.members.guildRepository.findUnique(guildId);
		if (!guild) throw new UnknownGuildError();
		return {nameplate_ids: sortedIds(guild.nameplateBlocklist)};
	}

	/**
	 * `PUT /guilds/{g}/nameplate-blocklist` (spec 5.6, 6.3): replaces the list. The list is written first, so
	 * every wear checked after it is refused; then one clearing job per newly blocked id takes the banner off its
	 * current wearers here, including a wear that passed its check just before the write (the job runs later and
	 * re-reads each member row). Recorded as `GUILD_UPDATE`. Ids are not checked against existing banners, so
	 * the answer reveals nothing about other communities' banners.
	 */
	async updateNameplateBlocklist(
		guildId: GuildID,
		userId: UserID,
		nameplateIds: ReadonlyArray<bigint>,
		auditLogReason?: string | null,
	): Promise<NameplateBlocklistResponse> {
		await this.gatewayService.getGuildData({userId, guildId});
		await this.contentHelpers.checkPermission({userId, guildId, permission: Permissions.MANAGE_GUILD});
		const guild = await this.members.guildRepository.findUnique(guildId);
		if (!guild) throw new UnknownGuildError();
		const next = new Set(nameplateIds);
		const previous = guild.nameplateBlocklist;
		const added = sortedIds(next).filter((id) => !previous.has(BigInt(id)));
		const removed = [...previous].some((id) => !next.has(id));
		if (added.length === 0 && !removed) return {nameplate_ids: sortedIds(previous)};
		const updated = await this.members.guildRepository.upsertPartial(
			guildId,
			{nameplate_blocklist: next.size > 0 ? next : null},
			guild.toRow(),
		);
		for (const id of added) {
			await enqueueClear({kind: 'blocked', guildId, nameplateId: BigInt(id)});
		}
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId,
			action: AuditLogActionType.GUILD_UPDATE,
			targetId: guildId,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(
				{nameplate_blocklist: sortedIds(previous)},
				{nameplate_blocklist: sortedIds(updated.nameplateBlocklist)},
			),
		});
		return {nameplate_ids: sortedIds(updated.nameplateBlocklist)};
	}

	/**
	 * `PUT /users/@me/cosmetics/everywhere` (spec 5.6, Decision 7): checks the choice once and each of the user's
	 * current communities' blocklists, answers both counts, and queues a job that writes the communities counted
	 * here (never one joined later, Q5), re-checking each before writing. The request is recorded as the latest
	 * for the fields it sets before the job is queued, so an earlier request's job, run late or redelivered,
	 * cannot overwrite it. Each request counts toward the user's `member_cosmetics_everywhere_per_minute` first.
	 */
	async setCosmeticsEverywhere(caller: CosmeticsCaller, choice: CosmeticsChoice): Promise<CosmeticsEverywhereResponse> {
		const userId = caller.user.id;
		if (refusesFlagAndPreset(choice)) throw wearError('FLAG_AND_PRESET');
		await this.takeUserLimit('everywhere', caller);
		const guildIds = await this.members.userRepository.getUserGuildIds(userId);
		const checked = await this.wearCheck.checkWearEverywhere(userId, guildIds, choice);
		if (!checked.ok) throw wearError(checked.error);
		// The job names the personal banner by its slot, never its id: it also carries the user id (lesson b). For the
		// same reason it only marks the flag and preset banners: the codes stay in the request's record, which the job
		// reads.
		const jobChoice: EverywhereJobChoice = {};
		if (choice.nameplateId !== undefined) jobChoice.nameplateId = choice.nameplateId;
		if (choice.nameFontId !== undefined) jobChoice.nameFontId = choice.nameFontId;
		if (choice.personalNameplateId !== undefined) jobChoice.personalSlot = checked.outcome.personal?.slot ?? null;
		if (choice.flag !== undefined) jobChoice.flag = true;
		if (choice.preset !== undefined) jobChoice.preset = true;
		if (everywhereChoiceChanges(jobChoice)) {
			const {flag: _flagMarked, preset: _presetMarked, ...recorded} = jobChoice;
			const record: EverywhereChoice = {...recorded};
			if (choice.flag !== undefined) record.flag = choice.flag;
			if (choice.preset !== undefined) record.preset = choice.preset;
			// The standing choice (#1541), for communities joined or created from now on. Written before the communities
			// are listed again below: a membership made meanwhile either reads this default when it is made, or is in
			// that second list and so in this request's job.
			await this.recordDefault(userId, {
				...record,
				...(choice.nameplateId !== undefined
					? {nameplateSourceGuildId: checked.outcome.nameplate?.guild_id ?? null}
					: {}),
			});
			const counted = new Set(guildIds.map((id) => id.toString()));
			const joinedSince = (await this.members.userRepository.getUserGuildIds(userId)).filter(
				(id) => !counted.has(id.toString()),
			);
			// A community joined since the first list is re-checked by the job like every other (blocklist included).
			const jobGuildIds = [...checked.guildIds, ...joinedSince];
			if (jobGuildIds.length > 0) {
				const requestId = await this.snowflakeService.generate();
				await recordEverywhereRequest(this.members.everywhere, userId, requestId, record);
				await enqueueApplyEverywhere({requestId, userId, guildIds: jobGuildIds, choice: jobChoice});
			}
		}
		return {
			guild_count: checked.guildIds.length,
			skipped_count: checked.skippedGuildIds.length,
			hidden_count: checked.hiddenGuildIds.length,
		};
	}

	/**
	 * The "set everywhere" job: for each community, the wear check again and the write, both under the member
	 * write lock. A source community left, a banner deleted or a block applied after the 202 is seen here; and a
	 * clearing job for any of those takes the same lock after this write, so it clears what was written. Under the
	 * same lock, a field a later request or a later choice in that community has set again is left alone, so jobs
	 * may run in any order, concurrently or redelivered.
	 */
	async applyCosmeticsEverywhere(job: ApplyEverywhereJob): Promise<ApplyEverywhereResult> {
		const requestCache = createRequestCache();
		// The personal slot is read once: a slot emptied or being deleted since the 202 is refused everywhere.
		const slot = job.choice.personalSlot;
		const personalId = slot == null ? null : await this.activePersonalId(job.userId, slot);
		const outcomes = await mapWithConcurrency(job.guildIds, EVERYWHERE_CONCURRENCY, (guildId) =>
			this.applyRechecked(job, guildId, requestCache, personalId),
		);
		return {
			applied: outcomes.filter((outcome) => outcome === 'applied').length,
			unchanged: outcomes.filter((outcome) => outcome === 'unchanged').length,
			refused: outcomes.filter((outcome) => outcome === 'refused').length,
			notMember: outcomes.filter((outcome) => outcome === 'not_member').length,
			superseded: outcomes.filter((outcome) => outcome === 'superseded').length,
		};
	}

	/** The id of the user's personal banner in `slot` when the slot is active, else null. */
	private async activePersonalId(userId: bigint, slot: number): Promise<bigint | null> {
		const row = await this.members.personal.getSlot(createUserID(userId), slot);
		return row?.state === 'active' && row.hash != null ? row.nameplate_id : null;
	}

	private async applyRechecked(
		job: ApplyEverywhereJob,
		guildId: bigint,
		requestCache: RequestCache,
		personalId: bigint | null,
	): Promise<EverywhereWriteOutcome> {
		const userId = job.userId;
		const guild = createGuildID(guildId);
		const user = createUserID(userId);
		const result = await withGuildMemberRoleWriteLock(this.members.locks, guild, user, async () => {
			const current = await this.members.guildRepository.getMember(guild, user);
			if (!current) return {outcome: 'not_member' as const, member: null};
			const live = await liveEverywhereChoice(this.members.everywhere, job, guildId);
			if (!everywhereChoiceChanges(live)) return {outcome: 'superseded' as const, member: null};
			const choice = wornChoice(userId, live, personalId);
			if (!choice) return {outcome: 'refused' as const, member: null};
			const outcome = await this.wearCheck.checkWear(userId, guildId, choice);
			if (!outcome.ok) return {outcome: 'refused' as const, member: null};
			// Checked again once the wearer index lists this membership: a deletion or block whose clearing job
			// walked the index between the check above and that index write would otherwise never see this wear.
			const written = await this.writeLocked(guild, user, current, chosenColumns(choice, outcome), async () => {
				const again = await this.wearCheck.checkWear(userId, guildId, choice);
				return again.ok;
			});
			if (written.gone) return {outcome: 'not_member' as const, member: null};
			if (written.refused) return {outcome: 'refused' as const, member: null};
			return {outcome: written.changed ? ('applied' as const) : ('unchanged' as const), member: written.member};
		});
		if (result.outcome === 'applied' && result.member) {
			await this.memberEvents.dispatchGuildMemberUpdate({guildId: guild, member: result.member, requestCache});
		}
		return result.outcome;
	}

	/** Makes `update` part of the user's standing choice (see `CosmeticsDefaults`), under the user's default lock. */
	private async recordDefault(userId: UserID, update: DefaultUpdate): Promise<void> {
		await withRetryingLock(this.members.everywhere, cosmeticsDefaultLockKey(userId), async () => {
			const previous = await this.members.defaults.get(userId);
			const next = mergeDefault(userId, previous, update, new Date());
			if (defaultIsEmpty(next)) {
				if (previous) await this.members.defaults.delete(userId);
				return;
			}
			await this.members.defaults.put(next);
		});
	}

	/**
	 * Takes fields off the user's standing choice: the flag (an admin took it off everywhere), or a community banner
	 * whose source community the user left (`sourceGuildId`). Nothing when the default does not name them.
	 */
	async clearDefault(userId: UserID, match: {flag: true} | {sourceGuildId: bigint}): Promise<void> {
		const current = await this.members.defaults.get(userId);
		if (!current) return;
		const update: DefaultUpdate = {};
		if ('flag' in match && current.flag != null) update.flag = null;
		if ('sourceGuildId' in match && current.nameplate_source_guild_id === match.sourceGuildId) {
			update.nameplateId = null;
		}
		if (Object.keys(update).length === 0) return;
		await withRetryingLock(this.members.everywhere, cosmeticsDefaultLockKey(userId), async () => {
			const latest = await this.members.defaults.get(userId);
			if (!latest) return;
			// Read again under the lock: a "set everywhere" since the first read chose something else to keep.
			if (update.nameplateId === null && latest.nameplate_source_guild_id !== current.nameplate_source_guild_id) {
				delete update.nameplateId;
			}
			if (Object.keys(update).length === 0) return;
			const next = mergeDefault(userId, latest, update, new Date());
			if (defaultIsEmpty(next)) await this.members.defaults.delete(userId);
			else await this.members.defaults.put(next);
		});
	}

	/**
	 * Wears the user's standing choice in a membership just made (#1541), before the membership is announced, and
	 * answers the member as written, or null when nothing was worn (no default, every field refused there, or the
	 * membership already gone). Each field is checked on its own with this community's wear check, so one refused
	 * field (a blocked banner, a source community left, the flag or preset feature off) leaves the others worn. Only
	 * fields the member row does not already set are written: a choice made in the community is never overwritten,
	 * and neither a flag nor a preset is put on where either is worn. Dispatches nothing: the caller's
	 * `GUILD_MEMBER_ADD` (or the new community's state) carries the result.
	 */
	async wearDefaultOnJoin(guildId: GuildID, userId: UserID): Promise<GuildMember | null> {
		const stored = await this.members.defaults.get(userId);
		if (!stored) return null;
		const candidates: Array<CosmeticsChoice> = [];
		if (stored.nameplate_id != null) candidates.push({nameplateId: stored.nameplate_id});
		if (stored.name_font_id != null) candidates.push({nameFontId: stored.name_font_id});
		if (stored.personal_slot != null) {
			const personalId = await this.activePersonalId(userId, stored.personal_slot);
			if (personalId != null) candidates.push({personalNameplateId: personalId});
		}
		if (stored.flag != null) candidates.push({flag: stored.flag});
		// Checked on its own like the others: off for the user (or a code no longer listed) leaves the rest worn.
		if (stored.preset != null) candidates.push({preset: stored.preset});
		const choice: CosmeticsChoice = {};
		const checked: WearOutcome & {ok: true} = {ok: true};
		for (const candidate of candidates) {
			const outcome = await this.wearCheck.checkWear(userId, guildId, candidate);
			if (!outcome.ok) continue;
			Object.assign(choice, candidate);
			const {ok: _ok, ...worn} = outcome;
			Object.assign(checked, worn);
		}
		if (Object.keys(choice).length === 0) return null;
		return withGuildMemberRoleWriteLock(this.members.locks, guildId, userId, async () => {
			const current = await this.members.guildRepository.getMember(guildId, userId);
			if (!current) return null;
			// A field already set here (a choice made in the community) is left alone.
			if (current.nameplateId != null) delete choice.nameplateId;
			if (current.nameFontId != null) delete choice.nameFontId;
			if (current.personalNameplateId != null) delete choice.personalNameplateId;
			// A flag is not put on over a preset worn here either: the row keeps one of the two.
			if (current.flagBanner != null || current.presetBanner != null) delete choice.flag;
			// Nor a preset over a flag or a preset worn here.
			if (current.flagBanner != null || current.presetBanner != null) delete choice.preset;
			if (Object.keys(choice).length === 0) return null;
			// Checked again once the wearer index lists this membership, as every wear is (#1453).
			const written = await this.writeLocked(guildId, userId, current, chosenColumns(choice, checked), async () => {
				const again = await this.wearCheck.checkWear(userId, guildId, choice);
				return again.ok;
			});
			if (written.gone || written.refused || !written.changed) return null;
			return written.member;
		});
	}

	/** Account deletion: the standing choice goes with the account. */
	async deleteDefault(userId: UserID): Promise<void> {
		await this.members.defaults.delete(userId);
	}

	/**
	 * `DELETE /guilds/{g}/members/{u}/cosmetics`: a moderator with `MANAGE_NICKNAMES` (and above the member)
	 * takes off the member's banner(s), font and/or flag banner in this community: `nameplate` both banner slots and
	 * the preset banner, `personalNameplate` the personal one only, `flag` the flag banner. Recorded as
	 * `MEMBER_UPDATE` with changes on `nameplate_id`, `personal_nameplate_id`, `name_font_id`, `flag` and `preset`.
	 */
	async resetCosmetics(
		guildId: GuildID,
		userId: UserID,
		actorId: UserID,
		parts: CosmeticsResetParts,
		auditLogReason?: string | null,
	): Promise<void> {
		const {checkPermission, checkTargetMember} = await getGuildAuth(this.gatewayService, this.members.userRepository, {
			userId: actorId,
			guildId,
		});
		await checkPermission(Permissions.MANAGE_NICKNAMES);
		if (actorId !== userId) await checkTargetMember(userId);
		const next: Partial<GuildMemberRow> = {};
		if (parts.nameplate) {
			next.nameplate_id = null;
			next.nameplate_hash = null;
			next.nameplate_source_guild_id = null;
			// A preset banner is a banner: "Reset banner" takes it off too (preset banners spec D7), no new field.
			next.preset_banner = null;
		}
		const clearsPersonal = parts.nameplate || parts.personalNameplate;
		if (clearsPersonal) next.personal_nameplate_id = null;
		if (parts.nameFont) {
			next.name_font_id = null;
			next.name_font_hash = null;
		}
		if (parts.flag) next.flag_banner = null;
		const {previous, member, changed} = await this.writeMemberCosmetics(guildId, userId, next, {
			nameplate: parts.nameplate,
			nameFont: parts.nameFont,
			personal: clearsPersonal,
			flag: parts.flag,
			preset: parts.nameplate,
		});
		if (!changed) return;
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId: actorId,
			action: AuditLogActionType.MEMBER_UPDATE,
			targetId: userId,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(
				serializeCosmeticsForAudit(previous),
				serializeCosmeticsForAudit(member),
			),
		});
	}

	/**
	 * Applies cosmetics columns to one member row under the member write lock, keeps `nameplate_wearers` and
	 * `font_wearers` in step, and dispatches `GUILD_MEMBER_UPDATE` when something changed.
	 */
	private async writeMemberCosmetics(
		guildId: GuildID,
		userId: UserID,
		next: Partial<GuildMemberRow>,
		fields: ChosenFields,
		confirm?: () => Promise<boolean>,
	): Promise<LockedWrite> {
		const result = await withGuildMemberRoleWriteLock(this.members.locks, guildId, userId, async () => {
			const current = await this.members.guildRepository.getMember(guildId, userId);
			if (!current) throw new UnknownGuildMemberError();
			const written = await this.writeLocked(guildId, userId, current, next, confirm);
			if (written.gone) throw new UnknownGuildMemberError();
			// Refused by `confirm`: nothing was written, and an earlier "set everywhere" request is not superseded.
			if (written.refused) return written;
			// This choice is later than any "set everywhere" request recorded so far: its job leaves these fields
			// alone here, even when this write changed nothing.
			await supersedeEverywhereInGuild(this.members.everywhere, userId, guildId, fields);
			return written;
		});
		if (result.changed) {
			await this.memberEvents.dispatchGuildMemberUpdate({
				guildId,
				member: result.member,
				requestCache: createRequestCache(),
			});
		}
		return result;
	}

	/**
	 * Writes `next` over the member row the caller read under the member write lock. A wearer row is added
	 * before the member row is written and removed after, so a clearing job that walks the indexes never misses
	 * a wearer. `confirm`, when given, runs after a new wearer row is added and before the member row is written:
	 * if it answers false, the rows just added are removed and nothing is written (`refused`).
	 *
	 * A personal banner (personal banners spec 5.3) is indexed twice: in `nameplate_wearers(id, g, u)`, like any
	 * banner, and in the community's `guild_personal_nameplate_wearers(g, u)`. That row is keyed by member, so a new
	 * choice overwrites it and it is deleted only when no personal banner is left; a refused or vanished write puts
	 * back what it named before.
	 */
	private async writeLocked(
		guildId: GuildID,
		userId: UserID,
		current: GuildMember,
		next: Partial<GuildMemberRow>,
		confirm?: () => Promise<boolean>,
	): Promise<LockedWrite> {
		const previousRow = current.toRow();
		const nextRow: GuildMemberRow = {...previousRow, ...next};
		const nameplateChanged = nextRow.nameplate_id !== previousRow.nameplate_id;
		const fontChanged = nextRow.name_font_id !== previousRow.name_font_id;
		const previousPersonal = previousRow.personal_nameplate_id ?? null;
		const nextPersonal = nextRow.personal_nameplate_id ?? null;
		const personalChanged = nextPersonal !== previousPersonal;
		const changed =
			nameplateChanged ||
			fontChanged ||
			personalChanged ||
			(nextRow.nameplate_hash ?? null) !== (previousRow.nameplate_hash ?? null) ||
			(nextRow.nameplate_source_guild_id ?? null) !== (previousRow.nameplate_source_guild_id ?? null) ||
			(nextRow.name_font_hash ?? null) !== (previousRow.name_font_hash ?? null) ||
			(nextRow.flag_banner ?? null) !== (previousRow.flag_banner ?? null) ||
			(nextRow.preset_banner ?? null) !== (previousRow.preset_banner ?? null);
		if (!changed) return {previous: current, member: current, changed: false};
		const addedNameplate = nameplateChanged ? (nextRow.nameplate_id ?? null) : null;
		const addedFont = fontChanged ? (nextRow.name_font_id ?? null) : null;
		const addedPersonal = personalChanged ? nextPersonal : null;
		if (addedNameplate != null) await this.nameplates.addWearer(addedNameplate, guildId, userId);
		if (addedFont != null) await this.members.fonts.addWearer(addedFont, guildId, userId);
		if (addedPersonal != null) {
			await this.nameplates.addWearer(addedPersonal, guildId, userId);
			await this.members.personal.addGuildWearer(guildId, userId, addedPersonal);
		}
		/** Takes the rows just added off again; the community's personal row then names what it named before. */
		const undoAdded = async (memberGone: boolean) => {
			if (addedNameplate != null) await this.nameplates.removeWearer(addedNameplate, guildId, userId);
			if (addedFont != null) await this.members.fonts.removeWearer(addedFont, guildId, userId);
			if (addedPersonal != null) {
				await this.nameplates.removeWearer(addedPersonal, guildId, userId);
				if (previousPersonal != null && !memberGone) {
					await this.members.personal.addGuildWearer(guildId, userId, previousPersonal);
				} else {
					await this.members.personal.removeGuildWearer(guildId, userId);
				}
			}
		};
		if (confirm && (addedNameplate != null || addedFont != null || addedPersonal != null) && !(await confirm())) {
			await undoAdded(false);
			return {previous: current, member: current, changed: false, refused: true};
		}
		// Update-only: a membership removed since `current` was read stays removed (no partial row, no guild index).
		const member = await this.members.guildRepository.patchMemberIfPresent(previousRow, next);
		if (!member) {
			await undoAdded(true);
			return {previous: current, member: current, changed: false, gone: true};
		}
		if (nameplateChanged && previousRow.nameplate_id != null) {
			await this.nameplates.removeWearer(previousRow.nameplate_id, guildId, userId);
		}
		if (nameplateChanged) {
			this.forgetWornBy(previousRow.nameplate_id);
			this.forgetWornBy(nextRow.nameplate_id);
		}
		if (personalChanged) {
			if (previousPersonal != null) await this.nameplates.removeWearer(previousPersonal, guildId, userId);
			if (nextPersonal == null) await this.members.personal.removeGuildWearer(guildId, userId);
			this.forgetWornBy(previousPersonal);
			this.forgetWornBy(nextPersonal);
		}
		if (fontChanged && previousRow.name_font_id != null) {
			await this.members.fonts.removeWearer(previousRow.name_font_id, guildId, userId);
		}
		return {previous: current, member, changed: true};
	}

	/**
	 * Clearing jobs (spec 5.6): takes off what one membership wears when it still matches `match`, re-reading the
	 * member row under the member write lock (the wearer indexes may be stale, so they are never trusted alone).
	 * A wearer index row for `match` that no longer describes the member is removed. Dispatches one
	 * `GUILD_MEMBER_UPDATE` when something was cleared, using the caller's request cache so a batch shares its
	 * user reads.
	 */
	async clearWornCosmetics(
		guildId: bigint,
		userId: bigint,
		match: WornMatch,
		requestCache: RequestCache = createRequestCache(),
	): Promise<ClearOutcome> {
		const guild = createGuildID(guildId);
		const user = createUserID(userId);
		const result = await withGuildMemberRoleWriteLock(this.members.locks, guild, user, async () => {
			const current = await this.members.guildRepository.getMember(guild, user);
			const patch = current ? clearPatch(current, match) : null;
			if (!current || !patch) {
				await this.removeStaleWearerRow(guild, user, match, !current);
				return {outcome: current ? ('not_worn' as const) : ('not_member' as const), member: null};
			}
			const written = await this.writeLocked(guild, user, current, patch);
			if (written.gone) {
				await this.removeStaleWearerRow(guild, user, match, true);
				return {outcome: 'not_member' as const, member: null};
			}
			// The write moved the indexes off what was worn; a stale row for `match` (another id) goes too.
			await this.removeStaleWearerRow(guild, user, match, false);
			return {outcome: written.changed ? ('cleared' as const) : ('not_worn' as const), member: written.member};
		});
		if (result.outcome === 'cleared' && result.member) {
			await this.memberEvents.dispatchGuildMemberUpdate({guildId: guild, member: result.member, requestCache});
		}
		return result.outcome;
	}

	/**
	 * With the member gone, its `guild_personal_nameplate_wearers` row is stale too, whatever it names; while the
	 * member is here that row describes what it wears now and is left alone.
	 */
	private async removeStaleWearerRow(
		guildId: GuildID,
		userId: UserID,
		match: WornMatch,
		memberGone: boolean,
	): Promise<void> {
		if ('nameplateId' in match) {
			await this.nameplates.removeWearer(match.nameplateId, guildId, userId);
			if (memberGone) await this.members.personal.removeGuildWearer(guildId, userId);
		}
		if ('fontId' in match) await this.members.fonts.removeWearer(match.fontId, guildId, userId);
	}

	/**
	 * The end of a banner deletion, run by the clearing job once every wearer is cleared: the media, then the
	 * rows. A banner that is available again (or was never deleted) is left alone; one already gone is done.
	 * Errors propagate so the worker retries; the unavailable row keeps the hash the retry needs.
	 */
	async finishNameplateDeletion(nameplateId: bigint): Promise<void> {
		const row = await this.nameplates.getById(nameplateId);
		if (!row || row.available) return;
		await this.nameplateImages.deleteMedia(nameplateId, row.hash);
		await this.nameplates.delete(row.guild_id, nameplateId);
	}

	/**
	 * The start of a `personal_replaced` job (personal banners spec 5.6): the by-id row as the table holds it now,
	 * never a cached copy, primed into this process's cache so every update the job builds names the current picture
	 * (a row that is no longer personal is forgotten instead).
	 */
	async refreshPersonalNameplate(nameplateId: bigint): Promise<void> {
		const row = await this.nameplates.getById(nameplateId);
		if (row) primePersonalById(row);
		else forgetPersonalById(nameplateId);
	}

	/**
	 * A `personal_replaced` job's member write (personal banners spec 5.6): re-reads the member under the member write
	 * lock and, when it still wears `nameplateId` and viewers there are shown it (`resolveMemberCosmetics` gives the
	 * personal banner: displayed, not blocked, the owner's own, within their limit), dispatches one
	 * `GUILD_MEMBER_UPDATE`. Where it is not displayed, viewers see the fallback, which a replace does not change. A
	 * wearer index row that no longer describes the member is removed.
	 */
	async resendPersonal(
		guildId: bigint,
		userId: bigint,
		nameplateId: bigint,
		requestCache: RequestCache = createRequestCache(),
	): Promise<ResendOutcome> {
		const guild = createGuildID(guildId);
		const user = createUserID(userId);
		// All under the lock, dispatch included: this re-sends a row it did not write, so a write that changes the
		// member meanwhile (taking the banner off) dispatches after it, never before a stale copy of the old row.
		return withGuildMemberRoleWriteLock(this.members.locks, guild, user, async (): Promise<ResendOutcome> => {
			const member = await this.members.guildRepository.getMember(guild, user);
			if (member?.personalNameplateId !== nameplateId) {
				await this.removeStaleWearerRow(guild, user, {nameplateId}, !member);
				return member ? 'not_worn' : 'not_member';
			}
			const community = await this.members.guildRepository.findUnique(guild);
			if (!community) return 'not_member';
			const cosmetics = await resolveMemberCosmetics(member, requestCache, community);
			if (cosmetics?.nameplate?.personal !== true || cosmetics.nameplate.id !== nameplateId.toString()) {
				return 'not_displayed';
			}
			// The guild just read, so the update is built from what the check saw (and the guild is read once).
			await this.memberEvents.dispatchGuildMemberUpdate({guildId: guild, member, requestCache, guild: community});
			return 'sent';
		});
	}

	/**
	 * A `personal_display_changed` job's member update (personal banners spec 5.4): re-reads the member under the member
	 * write lock and, while it wears a personal banner in the community, dispatches one `GUILD_MEMBER_UPDATE` built
	 * with the community as it is read now, so it shows the personal banner or the fallback as the flag says at this
	 * moment. Writes no member row. `nameplateId` is what the community's wearer index row names: a row whose member
	 * is gone, or who wears no personal banner there any more, is removed; a row naming an older choice is pointed at
	 * the current one. Either way the banner's own wearer row for an id the member no longer wears goes too.
	 */
	async resendDisplay(
		guildId: bigint,
		userId: bigint,
		nameplateId: bigint,
		requestCache: RequestCache = createRequestCache(),
	): Promise<DisplayOutcome> {
		const guild = createGuildID(guildId);
		const user = createUserID(userId);
		// All under the lock, dispatch included, as `resendPersonal`: a member write meanwhile dispatches after this.
		return withGuildMemberRoleWriteLock(this.members.locks, guild, user, async (): Promise<DisplayOutcome> => {
			const member = await this.members.guildRepository.getMember(guild, user);
			const worn = member?.personalNameplateId ?? null;
			const staleBannerRow = worn !== nameplateId && member?.nameplateId !== nameplateId;
			if (staleBannerRow) await this.nameplates.removeWearer(nameplateId, guild, user);
			if (!member || worn === null) {
				await this.members.personal.removeGuildWearer(guild, user);
				return member ? 'not_worn' : 'not_member';
			}
			if (worn !== nameplateId) await this.members.personal.addGuildWearer(guild, user, worn);
			const community = await this.members.guildRepository.findUnique(guild);
			if (!community) return 'not_member';
			await this.memberEvents.dispatchGuildMemberUpdate({guildId: guild, member, requestCache, guild: community});
			return 'sent';
		});
	}

	/**
	 * A `flag_display_changed` job's member update (flag banners): re-reads the member under the member write lock and,
	 * while it wears a flag banner in the community, dispatches one `GUILD_MEMBER_UPDATE` built with the community as
	 * it is read now, so the flag is there or not as `HIDE_FLAGS` says at this moment. Writes nothing.
	 */
	async resendFlagDisplay(
		guildId: bigint,
		userId: bigint,
		requestCache: RequestCache = createRequestCache(),
	): Promise<FlagDisplayOutcome> {
		const guild = createGuildID(guildId);
		const user = createUserID(userId);
		// All under the lock, dispatch included, as `resendDisplay`: a member write meanwhile dispatches after this.
		return withGuildMemberRoleWriteLock(this.members.locks, guild, user, async (): Promise<FlagDisplayOutcome> => {
			const member = await this.members.guildRepository.getMember(guild, user);
			if (!member) return 'not_member';
			if (member.flagBanner == null) return 'not_worn';
			const community = await this.members.guildRepository.findUnique(guild);
			if (!community) return 'not_member';
			await this.memberEvents.dispatchGuildMemberUpdate({guildId: guild, member, requestCache, guild: community});
			return 'sent';
		});
	}

	/**
	 * The external banner display switch's member update (`external_display_changed`, #1541): as `resendFlagDisplay`,
	 * for a member who still wears another community's banner here.
	 */
	async resendExternalDisplay(
		guildId: bigint,
		userId: bigint,
		requestCache: RequestCache = createRequestCache(),
	): Promise<FlagDisplayOutcome> {
		const guild = createGuildID(guildId);
		const user = createUserID(userId);
		return withGuildMemberRoleWriteLock(this.members.locks, guild, user, async (): Promise<FlagDisplayOutcome> => {
			const member = await this.members.guildRepository.getMember(guild, user);
			if (!member) return 'not_member';
			if (!wearsForeignCommunityBanner(member, guildId)) return 'not_worn';
			const community = await this.members.guildRepository.findUnique(guild);
			if (!community) return 'not_member';
			await this.memberEvents.dispatchGuildMemberUpdate({guildId: guild, member, requestCache, guild: community});
			return 'sent';
		});
	}

	/**
	 * The admin clear field `flag_banner` (flag banners): takes the user's flag banner off in every community they are
	 * a member of now, each through the member write (lock, `GUILD_MEMBER_UPDATE`, and any earlier "set everywhere"
	 * of the flag superseded there). Answers how many memberships it changed.
	 */
	async clearFlagEverywhere(userId: UserID): Promise<number> {
		// The standing choice first, so a community joined while this runs does not put the flag back on.
		await this.clearDefault(userId, {flag: true});
		const guildIds = await this.members.userRepository.getUserGuildIds(userId);
		const outcomes = await mapWithConcurrency(guildIds, EVERYWHERE_CONCURRENCY, async (guildId) => {
			try {
				const {changed} = await this.writeMemberCosmetics(
					guildId,
					userId,
					{flag_banner: null},
					{
						nameplate: false,
						nameFont: false,
						personal: false,
						flag: true,
						preset: false,
					},
				);
				return changed;
			} catch (error) {
				// Left the community since the list was read: nothing to clear there.
				if (error instanceof UnknownGuildMemberError) return false;
				throw error;
			}
		});
		return outcomes.filter(Boolean).length;
	}

	/** Whether the personal banner's slot is still `deleting`, so a `personal_deleted` job has work to do. */
	async personalDeletionPending(nameplateId: bigint): Promise<boolean> {
		const slot = await this.personalSlotOf(nameplateId);
		return slot?.state === 'deleting';
	}

	/**
	 * The end of a personal banner deletion (personal banners spec 5.1, Amended), run by the `personal_deleted` job
	 * once every wearer is cleared. Under the owner's slot lock: the slot's picture, and the by-id row's if it names
	 * another, go into the retired set (the cron deletes each only if no row names it again then); the slot becomes
	 * `empty` with no hash, so its id is reused by the next upload; the by-id row is kept, unavailable, so the id (and
	 * any community's block of it) survives. A slot that is not `deleting` (already emptied, or used again since) is
	 * left alone. Nothing is deleted from storage here.
	 */
	async finishPersonalNameplateDeletion(nameplateId: bigint): Promise<void> {
		const byId = await this.nameplates.getById(nameplateId);
		if (byId?.guild_id !== PERSONAL_SCOPE || byId.owner_id == null) return;
		const ownerId = createUserID(byId.owner_id);
		await withCosmeticsLock(this.members.locks, `cosmetics:personal:${ownerId}`, async () => {
			const slot = (await this.members.personal.listSlots(ownerId)).find((row) => row.nameplate_id === nameplateId);
			if (slot?.state !== 'deleting') return;
			const current = await this.nameplates.getById(nameplateId);
			const retirement = this.members.personalRetirement();
			if (slot.hash != null) await retirement.retirePicture(nameplateId, slot.hash);
			if (current?.hash != null && current.hash !== slot.hash) {
				await retirement.retirePicture(nameplateId, current.hash);
			}
			if (current?.available) {
				await this.nameplates.setPersonalById(nameplateId, {
					hash: current.hash,
					animated: current.animated,
					available: false,
				});
			}
			await this.members.personal.upsertSlot({
				...slot,
				state: 'empty',
				hash: null,
				updated_at: new Date(),
				version: slot.version + 1,
			});
			forgetPersonalById(nameplateId);
		});
		this.forgetWornBy(nameplateId);
	}

	/** The slot row of a personal banner, through its by-id row's owner (one bounded slot read). */
	private async personalSlotOf(nameplateId: bigint) {
		const byId = await this.nameplates.getById(nameplateId);
		if (byId?.guild_id !== PERSONAL_SCOPE || byId.owner_id == null) return null;
		const slots = await this.members.personal.listSlots(createUserID(byId.owner_id));
		return slots.find((row) => row.nameplate_id === nameplateId) ?? null;
	}

	/**
	 * The first half of deleting a community's banners (spec 5.6): each is hidden, so no new wear passes the
	 * check while the community is being deleted. No `GUILD_NAMEPLATES_UPDATE`: the community is going.
	 */
	async hideGuildNameplates(guildId: GuildID): Promise<void> {
		const rows = await this.nameplates.listByGuild(guildId);
		for (const row of rows) {
			if (row.available) await this.nameplates.markUnavailable(guildId, row.nameplate_id);
		}
	}

	/**
	 * The second half: a clearing job per banner clears its wearers in every community, then deletes it. Called
	 * only once the community's member rows are deleted: a job that ran earlier could read one of them under the
	 * member lock and write it back after the (unlocked) member delete, leaving a ghost membership. Idempotent,
	 * so a deletion retry calls it again for banners whose jobs were not queued.
	 */
	async purgeGuildNameplates(guildId: GuildID): Promise<void> {
		const rows = await this.nameplates.listByGuild(guildId);
		for (const row of rows) {
			if (row.available) await this.nameplates.markUnavailable(guildId, row.nameplate_id);
			await enqueueClear({kind: 'nameplate_deleted', nameplateId: row.nameplate_id});
		}
	}

	private moderationContext(userId: UserID, guildId: GuildID) {
		return {userId, guildId, channelId: null, messageId: null, surface: 'nameplate' as const};
	}
}

/**
 * A member write done under the member write lock; `refused` when its `confirm` failed and `gone` when the
 * membership no longer exists, in both cases with nothing written.
 */
interface LockedWrite {
	previous: GuildMember;
	member: GuildMember;
	changed: boolean;
	refused?: true;
	/** The membership was removed after `current` was read: nothing was written and nothing is dispatched. */
	gone?: true;
}

function wearError(error: WearError): Error {
	switch (error) {
		case 'UNKNOWN_NAMEPLATE':
			return new UnknownNameplateError();
		case 'UNKNOWN_COSMETIC_FONT':
			return new UnknownCosmeticFontError();
		case 'NAMEPLATE_BLOCKED_IN_GUILD':
			return new NameplateBlockedInGuildError();
		case 'MISSING_PERMISSIONS':
			return new MissingPermissionsError();
		case 'INVALID_FLAG':
			return InputValidationError.fromCode('flag', ValidationErrorCodes.INVALID_FORMAT);
		case 'INVALID_PRESET':
		case 'FLAG_AND_PRESET':
			return InputValidationError.fromCode('preset', ValidationErrorCodes.INVALID_FORMAT);
	}
}

/**
 * The member columns a checked choice writes: an omitted field is left alone. The one function that builds the
 * member row, so it keeps at most one of a flag and a preset banner (preset banners spec 4.3) for every writer: a
 * preset code clears the flag, a flag code clears the preset, and `null` clears only its own column. A choice with
 * both codes never gets here (`refusesFlagAndPreset`, and the wear check).
 */
function chosenColumns(choice: CosmeticsChoice, outcome: WearOutcome & {ok: true}): Partial<GuildMemberRow> {
	const next: Partial<GuildMemberRow> = {};
	if (choice.nameplateId !== undefined) {
		const row = outcome.nameplate ?? null;
		next.nameplate_id = row?.nameplate_id ?? null;
		next.nameplate_hash = row?.hash ?? null;
		next.nameplate_source_guild_id = row ? row.guild_id : null;
	}
	if (choice.nameFontId !== undefined) {
		const row = outcome.font ?? null;
		next.name_font_id = row?.font_id ?? null;
		next.name_font_hash = row?.hash ?? null;
	}
	// The personal slot holds the id only: its hash is read from the by-id row when payloads are built.
	if (choice.personalNameplateId !== undefined) next.personal_nameplate_id = outcome.personal?.nameplate_id ?? null;
	// A flag banner is its code alone: nothing to index, nothing to denormalise.
	if (choice.flag !== undefined) next.flag_banner = outcome.flag ?? null;
	// A preset banner is its code alone too.
	if (choice.preset !== undefined) next.preset_banner = outcome.preset ?? null;
	if (next.flag_banner != null) next.preset_banner = null;
	if (next.preset_banner != null) next.flag_banner = null;
	return next;
}

/**
 * A "set everywhere" job's live choice as the wear check takes it: the personal slot becomes the id it held when
 * the job started (`personalId`), or the whole write is refused (null) when a personal banner is to be worn and
 * the slot is no longer active. A null slot takes the personal banner off. A preset banner code no longer listed, or
 * a personal one `userId` no longer owns, is left out and the rest is worn (refused, null, when nothing else is
 * left).
 */
function wornChoice(userId: bigint, live: EverywhereChoice, personalId: bigint | null): CosmeticsChoice | null {
	const choice: CosmeticsChoice = {};
	if (live.flag !== undefined) choice.flag = live.flag;
	if (live.preset === null || (isPresetBannerCode(live.preset) && userMayChoosePreset(userId, live.preset))) {
		choice.preset = live.preset;
	} else if (live.preset !== undefined && Object.keys(live).length === 1) return null;
	if (live.nameplateId !== undefined) choice.nameplateId = live.nameplateId;
	if (live.nameFontId !== undefined) choice.nameFontId = live.nameFontId;
	if (live.personalSlot === null) choice.personalNameplateId = null;
	if (live.personalSlot != null) {
		if (personalId == null) return null;
		choice.personalNameplateId = personalId;
	}
	return choice;
}

/** Ids as decimal strings, in ascending numeric order. */
function sortedIds(ids: Iterable<bigint>): Array<string> {
	return [...ids].sort(compareIds).map((id) => id.toString());
}

function compareIds(a: bigint, b: bigint): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}

/** The audit snapshot of what a member wears: ids only, never the banner's source community. */
function serializeCosmeticsForAudit(member: GuildMember): Record<string, unknown> {
	return {
		nameplate_id: member.nameplateId?.toString() ?? null,
		personal_nameplate_id: member.personalNameplateId?.toString() ?? null,
		name_font_id: member.nameFontId?.toString() ?? null,
		flag: member.flagBanner,
		preset: member.presetBanner,
	};
}

/** The columns a clearing job writes when the member still wears what `match` names, else null. */
function clearPatch(member: GuildMember, match: WornMatch): Partial<GuildMemberRow> | null {
	const clearNameplate = {nameplate_id: null, nameplate_hash: null, nameplate_source_guild_id: null};
	if ('nameplateId' in match) {
		// An id worn in either slot comes off there (a personal id is only ever in the personal one).
		const patch: Partial<GuildMemberRow> = {};
		if (member.nameplateId === match.nameplateId) Object.assign(patch, clearNameplate);
		if (member.personalNameplateId === match.nameplateId) patch.personal_nameplate_id = null;
		return Object.keys(patch).length > 0 ? patch : null;
	}
	// `source_left` never matches a personal banner: its source is PERSONAL_SCOPE, never a community.
	if ('fontId' in match) return member.nameFontId === match.fontId ? {name_font_id: null, name_font_hash: null} : null;
	return member.nameplateId != null && member.nameplateSourceGuildId === match.sourceGuildId ? clearNameplate : null;
}

const NAMEPLATE_COUNT_LOCK_TTL_SECONDS = 10;
const NAMEPLATE_COUNT_LOCK_RETRY_DELAY_MS = 25;
const NAMEPLATE_COUNT_LOCK_MAX_WAIT_MS = 5000;

/**
 * Runs `fn` holding the lock on one scope's banner count (a community, or `INSTANCE_SCOPE`), so a count check and
 * the insert it allows are not interleaved with another upload's. Held only for the count and the insert, never
 * for an encode.
 */
export async function withNameplateCountLock<T>(
	locks: GuildMemberRoleWriteLocks,
	scope: bigint,
	fn: () => Promise<T>,
): Promise<T> {
	return withCosmeticsLock(locks, `cosmetics:nameplates:${scope}:count`, fn);
}

/**
 * Runs `fn` holding the cosmetics lock `lockKey` (held at most `NAMEPLATE_COUNT_LOCK_TTL_SECONDS`), waiting up to
 * `NAMEPLATE_COUNT_LOCK_MAX_WAIT_MS` for it; a lock still held then is `RESOURCE_LOCKED`.
 */
export async function withCosmeticsLock<T>(
	locks: GuildMemberRoleWriteLocks,
	lockKey: string,
	fn: () => Promise<T>,
): Promise<T> {
	const startedAt = Date.now();
	let token: string | null = null;
	while (token === null && Date.now() - startedAt < NAMEPLATE_COUNT_LOCK_MAX_WAIT_MS) {
		token = await locks.acquireLock(lockKey, NAMEPLATE_COUNT_LOCK_TTL_SECONDS);
		if (token === null) await new Promise((resolve) => setTimeout(resolve, NAMEPLATE_COUNT_LOCK_RETRY_DELAY_MS));
	}
	if (token === null) throw new ResourceLockedError();
	try {
		return await fn();
	} finally {
		await locks.releaseLock(lockKey, token).catch(() => {});
	}
}
