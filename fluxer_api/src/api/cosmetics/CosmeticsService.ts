// SPDX-License-Identifier: AGPL-3.0-or-later

import {createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {mapNameplateToResponse, serializeNameplateForAudit} from '@app/api/cosmetics/CosmeticsMappers';
import type {NameplateImageService} from '@app/api/cosmetics/NameplateImageService';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {ContentHelpers} from '@app/api/guild/services/content/ContentHelpers';
import {resolveGuildLimit} from '@app/api/guild/services/content/ExpressionHelpers';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import type {UserCacheService} from '@app/api/infrastructure/UserCacheService';
import {Logger} from '@app/api/Logger';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {MAX_GUILD_NAMEPLATES, NAMEPLATE_UPLOAD_MAX_SIZE} from '@fluxer/constants/src/CosmeticsConstants';
import {MaxGuildNameplatesError} from '@fluxer/errors/src/domains/cosmetics/MaxGuildNameplatesError';
import {UnknownNameplateError} from '@fluxer/errors/src/domains/cosmetics/UnknownNameplateError';
import type {NameplateResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';

/**
 * Who deletes a community banner:
 * - a member, checked like the soundboard (the creator with `CREATE_EXPRESSIONS`, else `MANAGE_EXPRESSIONS`)
 *   and recorded in the guild audit log;
 * - an instance admin, already authorised by the admin route (ACL `asset:purge`), which records the write
 *   itself through `recordAdminWrite`.
 */
export type Actor = {kind: 'member'; userId: UserID; auditLogReason?: string | null} | {kind: 'admin'; userId: UserID};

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
	constructor(
		private readonly nameplates: NameplateRepository,
		private readonly nameplateImages: NameplateImageService,
		private readonly gatewayService: IGatewayService,
		private readonly snowflakeService: ISnowflakeService,
		private readonly contentHelpers: ContentHelpers,
		private readonly limitConfigService: LimitConfigService,
		private readonly userCacheService: Pick<UserCacheService, 'getUserPartialResponses'>,
	) {}

	/** The community's available banners, with their uploader and wearer count. Members only. */
	async listGuildNameplates(guildId: GuildID, viewerId: UserID): Promise<Array<NameplateResponse>> {
		await this.gatewayService.getGuildData({userId: viewerId, guildId});
		return this.buildGuildList(guildId);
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
	 * Deletes a banner: it is first marked unavailable so no new wear passes the check, then its rows and its
	 * media are removed. Task 10 clears its wearers between those two steps. A row already marked unavailable
	 * is a delete that failed partway, so it is accepted here and the retry finishes the job.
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
		await this.nameplates.delete(guildId, id);
		await this.nameplateImages.deleteMedia(id, current.hash).catch((error) => {
			Logger.error(
				{error, guildId: guildId.toString(), nameplateId: id.toString()},
				'Failed to delete nameplate media',
			);
		});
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

	private moderationContext(userId: UserID, guildId: GuildID) {
		return {userId, guildId, channelId: null, messageId: null, surface: 'nameplate' as const};
	}
}
