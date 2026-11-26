// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import type {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {type ClearOutcome, enqueueClear, type WornMatch} from '@app/api/cosmetics/CosmeticsCleanup';
import {
	mapCosmeticFontToResponse,
	mapNameplateToResponse,
	serializeNameplateForAudit,
} from '@app/api/cosmetics/CosmeticsMappers';
import type {NameplateImageService} from '@app/api/cosmetics/NameplateImageService';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {type CosmeticsChoice, WearCheck, type WearError, type WearOutcome} from '@app/api/cosmetics/WearCheck';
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
import {createRequestCache, type RequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {GuildMember} from '@app/api/models/GuildMember';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {
	INSTANCE_SCOPE,
	MAX_GUILD_NAMEPLATES,
	NAMEPLATE_UPLOAD_MAX_SIZE,
} from '@fluxer/constants/src/CosmeticsConstants';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {MaxGuildNameplatesError} from '@fluxer/errors/src/domains/cosmetics/MaxGuildNameplatesError';
import {NameplateBlockedInGuildError} from '@fluxer/errors/src/domains/cosmetics/NameplateBlockedInGuildError';
import {UnknownCosmeticFontError} from '@fluxer/errors/src/domains/cosmetics/UnknownCosmeticFontError';
import {UnknownNameplateError} from '@fluxer/errors/src/domains/cosmetics/UnknownNameplateError';
import {UnknownGuildMemberError} from '@fluxer/errors/src/domains/guild/UnknownGuildMemberError';
import type {
	CosmeticsCatalogueResponse,
	NameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';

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
}

/** Which parts a moderator takes off. */
export interface CosmeticsResetParts {
	nameplate: boolean;
	nameFont: boolean;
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
export class CosmeticsService {
	private readonly wearCheck: WearCheck;
	private readonly memberEvents: GuildMemberEventService;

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
	 * the default community limits. No guild context, so the limits are the instance defaults.
	 */
	async getCatalogue(): Promise<CosmeticsCatalogueResponse> {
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
		const maxUploadBytes = resolveGuildLimit(
			this.limitConfigService,
			'nameplate_upload_max_size',
			NAMEPLATE_UPLOAD_MAX_SIZE,
			guildData.features,
		);
		const prepared = await this.nameplateImages.prepare(body.image, maxUploadBytes);
		const nameplateId = await this.snowflakeService.generate();
		await this.nameplateImages.upload(nameplateId, prepared);
		const row: NameplateRow = {
			guild_id: guildId,
			nameplate_id: nameplateId,
			name: body.name,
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
		await this.dispatchGuildNameplatesUpdate(guildId);
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId,
			action: AuditLogActionType.NAMEPLATE_CREATE,
			targetId: nameplateId,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(null, serializeNameplateForAudit(row)),
		});
		return this.mapWithExtras(row);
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

	private async buildGuildList(guildId: GuildID): Promise<Array<NameplateResponse>> {
		const rows = (await this.nameplates.listByGuild(guildId)).filter((row) => row.available);
		const creatorIds = [...new Set(rows.map((row) => createUserID(row.creator_id)))];
		const [users, wornBy] = await Promise.all([
			this.userCacheService.getUserPartialResponses(creatorIds, createRequestCache()),
			Promise.all(rows.map((row) => this.nameplates.countWearers(row.nameplate_id))),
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

	/** The wear check (spec 5.4 steps 1-5) for one target community. */
	async checkWear(userId: bigint, targetGuildId: bigint, choice: CosmeticsChoice): Promise<WearOutcome> {
		return this.wearCheck.checkWear(userId, targetGuildId, choice);
	}

	/** `PUT /guilds/{g}/members/@me/cosmetics`: checks the choice, then wears it in that community. */
	async updateMyCosmetics(guildId: GuildID, userId: UserID, choice: CosmeticsChoice): Promise<GuildMemberResponse> {
		// Membership of the target community: a non-member gets UNKNOWN_GUILD, as for every guild route.
		await this.gatewayService.getGuildData({userId, guildId});
		const outcome = await this.wearCheck.checkWear(userId, guildId, choice);
		if (!outcome.ok) throw wearError(outcome.error);
		return this.applyCosmetics(userId, guildId, choice, outcome);
	}

	/**
	 * Writes a checked choice to the member row and the wearer indexes, then dispatches `GUILD_MEMBER_UPDATE`.
	 * A wearer row is added before the member row is written and removed after, so a clearing job that walks
	 * the indexes never misses a wearer.
	 */
	async applyCosmetics(
		userId: bigint,
		guildId: bigint,
		choice: CosmeticsChoice,
		outcome: WearOutcome,
	): Promise<GuildMemberResponse> {
		if (!outcome.ok) throw wearError(outcome.error);
		const guild = createGuildID(guildId);
		const user = createUserID(userId);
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
		const {member} = await this.writeMemberCosmetics(guild, user, next);
		return mapGuildMemberToResponse(member, this.userCacheService, createRequestCache());
	}

	/**
	 * `DELETE /guilds/{g}/members/{u}/cosmetics`: a moderator with `MANAGE_NICKNAMES` (and above the member)
	 * takes off the member's banner and/or font in this community. Recorded as `MEMBER_UPDATE` with changes on
	 * `nameplate_id` and `name_font_id`.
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
		}
		if (parts.nameFont) {
			next.name_font_id = null;
			next.name_font_hash = null;
		}
		const {previous, member, changed} = await this.writeMemberCosmetics(guildId, userId, next);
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
	): Promise<{previous: GuildMember; member: GuildMember; changed: boolean}> {
		const result = await withGuildMemberRoleWriteLock(this.members.locks, guildId, userId, async () => {
			const current = await this.members.guildRepository.getMember(guildId, userId);
			if (!current) throw new UnknownGuildMemberError();
			return this.writeLocked(guildId, userId, current, next);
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
	 * a wearer.
	 */
	private async writeLocked(
		guildId: GuildID,
		userId: UserID,
		current: GuildMember,
		next: Partial<GuildMemberRow>,
	): Promise<{previous: GuildMember; member: GuildMember; changed: boolean}> {
		const previousRow = current.toRow();
		const nextRow: GuildMemberRow = {...previousRow, ...next};
		const nameplateChanged = nextRow.nameplate_id !== previousRow.nameplate_id;
		const fontChanged = nextRow.name_font_id !== previousRow.name_font_id;
		const changed =
			nameplateChanged ||
			fontChanged ||
			(nextRow.nameplate_hash ?? null) !== (previousRow.nameplate_hash ?? null) ||
			(nextRow.nameplate_source_guild_id ?? null) !== (previousRow.nameplate_source_guild_id ?? null) ||
			(nextRow.name_font_hash ?? null) !== (previousRow.name_font_hash ?? null);
		if (!changed) return {previous: current, member: current, changed: false};
		if (nameplateChanged && nextRow.nameplate_id != null) {
			await this.nameplates.addWearer(nextRow.nameplate_id, guildId, userId);
		}
		if (fontChanged && nextRow.name_font_id != null) {
			await this.members.fonts.addWearer(nextRow.name_font_id, guildId, userId);
		}
		const member = await this.members.guildRepository.upsertMember(nextRow, previousRow);
		if (nameplateChanged && previousRow.nameplate_id != null) {
			await this.nameplates.removeWearer(previousRow.nameplate_id, guildId, userId);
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
				await this.removeStaleWearerRow(guild, user, match);
				return {outcome: current ? ('not_worn' as const) : ('not_member' as const), member: null};
			}
			const written = await this.writeLocked(guild, user, current, patch);
			// The write moved the indexes off what was worn; a stale row for `match` (another id) goes too.
			await this.removeStaleWearerRow(guild, user, match);
			return {outcome: written.changed ? ('cleared' as const) : ('not_worn' as const), member: written.member};
		});
		if (result.outcome === 'cleared' && result.member) {
			await this.memberEvents.dispatchGuildMemberUpdate({guildId: guild, member: result.member, requestCache});
		}
		return result.outcome;
	}

	private async removeStaleWearerRow(guildId: GuildID, userId: UserID, match: WornMatch): Promise<void> {
		if ('nameplateId' in match) await this.nameplates.removeWearer(match.nameplateId, guildId, userId);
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
	}
}

/** The audit snapshot of what a member wears: ids only, never the banner's source community. */
function serializeCosmeticsForAudit(member: GuildMember): Record<string, unknown> {
	return {
		nameplate_id: member.nameplateId?.toString() ?? null,
		name_font_id: member.nameFontId?.toString() ?? null,
	};
}

/** The columns a clearing job writes when the member still wears what `match` names, else null. */
function clearPatch(member: GuildMember, match: WornMatch): Partial<GuildMemberRow> | null {
	const clearNameplate = {nameplate_id: null, nameplate_hash: null, nameplate_source_guild_id: null};
	if ('nameplateId' in match) return member.nameplateId === match.nameplateId ? clearNameplate : null;
	if ('fontId' in match) return member.nameFontId === match.fontId ? {name_font_id: null, name_font_hash: null} : null;
	return member.nameplateId != null && member.nameplateSourceGuildId === match.sourceGuildId ? clearNameplate : null;
}
