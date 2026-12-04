// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import {createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {type CosmeticFontRepository, cosmeticFontStorageKey} from '@app/api/cosmetics/CosmeticFontRepository';
import {enqueueClear} from '@app/api/cosmetics/CosmeticsCleanup';
import {mapCosmeticFontToAdminResponse, mapNameplateToResponse} from '@app/api/cosmetics/CosmeticsMappers';
import {type CosmeticsService, withNameplateCountLock} from '@app/api/cosmetics/CosmeticsService';
import {sanitizeFont} from '@app/api/cosmetics/FontSanitizer';
import {validateFont} from '@app/api/cosmetics/FontValidator';
import {FONT_CACHE_TTL_MS, forgetCachedCosmeticFont} from '@app/api/cosmetics/MemberCosmeticsView';
import type {NameplateImageService, PreparedNameplate} from '@app/api/cosmetics/NameplateImageService';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {resolveGuildLimit} from '@app/api/guild/services/content/ExpressionHelpers';
import type {GuildMemberRoleWriteLocks} from '@app/api/guild/services/member/GuildMemberRoleWriteLock';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import type {UserCacheService} from '@app/api/infrastructure/UserCacheService';
import {Logger} from '@app/api/Logger';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import {
	INSTANCE_SCOPE,
	MAX_INSTANCE_FONTS,
	MAX_INSTANCE_NAMEPLATES,
	NAMEPLATE_UPLOAD_MAX_SIZE,
} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MaxGuildNameplatesError} from '@fluxer/errors/src/domains/cosmetics/MaxGuildNameplatesError';
import {MaxInstanceFontsError} from '@fluxer/errors/src/domains/cosmetics/MaxInstanceFontsError';
import {UnknownCosmeticFontError} from '@fluxer/errors/src/domains/cosmetics/UnknownCosmeticFontError';
import {UnknownNameplateError} from '@fluxer/errors/src/domains/cosmetics/UnknownNameplateError';
import {UnknownGuildError} from '@fluxer/errors/src/domains/guild/UnknownGuildError';
import type {
	AdminCosmeticFontResponse,
	CosmeticFontCreateRequest,
	CosmeticFontUpdateRequest,
	NameplateCreateRequest,
	NameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {URLType} from '@fluxer/schema/src/primitives/UrlValidators';

const FONT_CONTENT_TYPES = {ttf: 'font/ttf', otf: 'font/otf'} as const;
const LICENCE_FIELDS = ['licence', 'licence_url', 'attribution'] as const;
/** How long after a font is hidden its clearing job (and so its file deletion) runs: past every process cache. */
export const FONT_DELETION_DELAY_MS = FONT_CACHE_TTL_MS + 5_000;

export interface AdminCosmeticsServiceDeps {
	cosmetics: Pick<CosmeticsService, 'deleteGuildNameplate'>;
	nameplates: NameplateRepository;
	fonts: CosmeticFontRepository;
	nameplateImages: NameplateImageService;
	storageService: IStorageService;
	snowflakeService: ISnowflakeService;
	guildRepository: Pick<GuildRepository, 'findUnique'>;
	userCacheService: UserCacheService;
	limitConfigService: LimitConfigService;
	/** The banner count lock (`withNameplateCountLock`), shared with community uploads. */
	locks: GuildMemberRoleWriteLocks;
}

function md5Short(bytes: Uint8Array): string {
	return crypto.createHash('md5').update(bytes).digest('hex').slice(0, 8);
}

/**
 * The instance admin's cosmetics (spec 5.4 "Admin routes"): instance banners (`guild_nameplates` partition 0),
 * instance fonts, and any community's banners. Every route authorises with `requireAdminACL` and records the
 * write itself; nothing here dispatches an event, since the instance catalogue has none (spec 5.5).
 */
export class AdminCosmeticsService {
	constructor(private readonly deps: AdminCosmeticsServiceDeps) {}

	/**
	 * Every instance banner, a deletion that has not finished included (`available: false`), so an admin can find
	 * one whose clearing job gave up and delete it again.
	 */
	async listInstanceNameplates(): Promise<Array<NameplateResponse>> {
		return this.withExtras(await this.deps.nameplates.listByGuild(INSTANCE_SCOPE));
	}

	/** Uploads an instance banner, through the same pipeline as a community's (640x128 WebP). */
	async createInstanceNameplate(adminUserId: UserID, body: NameplateCreateRequest): Promise<NameplateResponse> {
		const {nameplateImages, limitConfigService} = this.deps;
		const existing = await this.listAvailable(INSTANCE_SCOPE);
		if (existing.length >= MAX_INSTANCE_NAMEPLATES) {
			throw new MaxGuildNameplatesError(MAX_INSTANCE_NAMEPLATES);
		}
		const maxUploadBytes = resolveGuildLimit(
			limitConfigService,
			'nameplate_upload_max_size',
			NAMEPLATE_UPLOAD_MAX_SIZE,
			null,
		);
		const prepared = await nameplateImages.prepare(body.image, maxUploadBytes);
		return withNameplateCountLock(this.deps.locks, INSTANCE_SCOPE, async () => {
			if ((await this.listAvailable(INSTANCE_SCOPE)).length >= MAX_INSTANCE_NAMEPLATES) {
				throw new MaxGuildNameplatesError(MAX_INSTANCE_NAMEPLATES);
			}
			return this.storeInstanceNameplate(adminUserId, body.name, prepared);
		});
	}

	private async storeInstanceNameplate(
		adminUserId: UserID,
		name: string,
		prepared: PreparedNameplate,
	): Promise<NameplateResponse> {
		const {nameplates, nameplateImages, snowflakeService} = this.deps;
		const nameplateId = await snowflakeService.generate();
		await nameplateImages.upload(nameplateId, prepared);
		const row: NameplateRow = {
			guild_id: INSTANCE_SCOPE,
			nameplate_id: nameplateId,
			name,
			hash: prepared.hash,
			animated: prepared.animated,
			size_bytes: prepared.sizeBytes,
			creator_id: adminUserId,
			created_at: new Date(),
			available: true,
			version: 1,
		};
		try {
			await nameplates.create(row);
		} catch (error) {
			Logger.error({error, nameplateId: nameplateId.toString()}, 'Failed to persist instance nameplate');
			await nameplateImages.deleteMedia(nameplateId, prepared.hash).catch(() => {});
			throw error;
		}
		return (await this.withExtras([row]))[0]!;
	}

	async renameInstanceNameplate(id: bigint, name: string): Promise<NameplateResponse> {
		const current = await this.deps.nameplates.get(INSTANCE_SCOPE, id);
		if (!current?.available) throw new UnknownNameplateError();
		const renamed = await this.deps.nameplates.rename(INSTANCE_SCOPE, id, name);
		if (!renamed) throw new UnknownNameplateError();
		return (await this.withExtras([renamed]))[0]!;
	}

	/**
	 * Deletes an instance banner as a community banner is deleted (spec 5.6): hidden first, then the clearing job
	 * takes it off every wearer and only then deletes its media and rows. A banner already hidden is a delete
	 * that failed partway; the retry queues the job again.
	 */
	async deleteInstanceNameplate(id: bigint): Promise<void> {
		const current = await this.deps.nameplates.get(INSTANCE_SCOPE, id);
		if (!current) throw new UnknownNameplateError();
		await this.deps.nameplates.markUnavailable(INSTANCE_SCOPE, id);
		await enqueueClear({kind: 'nameplate_deleted', nameplateId: id});
	}

	/**
	 * A community's banners, with uploader and wearer count, for the guild page's Banners tab. A deletion that has
	 * not finished is listed with `available: false`, so it can be deleted again.
	 */
	async listGuildNameplates(guildId: GuildID): Promise<Array<NameplateResponse>> {
		await this.requireGuild(guildId);
		return this.withExtras(await this.deps.nameplates.listByGuild(guildId));
	}

	/** Removes any community's banner; its wearers are cleared by the clearing job (spec 5.6). */
	async deleteGuildNameplate(guildId: GuildID, id: bigint, adminUserId: UserID): Promise<void> {
		await this.requireGuild(guildId);
		await this.deps.cosmetics.deleteGuildNameplate(guildId, id, {kind: 'admin', userId: adminUserId});
	}

	/** Every instance font, disabled ones included. */
	async listFonts(): Promise<Array<AdminCosmeticFontResponse>> {
		return (await this.deps.fonts.list()).map(mapCosmeticFontToAdminResponse);
	}

	/**
	 * Uploads an instance font: the licence fields are required, then the file goes through the sfnt validator
	 * (spec 5.3) against every family the instance already has, then through the OpenType Sanitizer
	 * (`FontSanitizer`, charles/fluxer-native#1495). The sanitised file is validated again, and it is what is stored,
	 * at `cosmetic-fonts/{font_id}/{hash}.{ttf|otf}` (hash and size of the stored file).
	 */
	async createFont(body: CosmeticFontCreateRequest): Promise<AdminCosmeticFontResponse> {
		const licence = requireLicenceFields(body);
		const {fonts, storageService, snowflakeService} = this.deps;
		const existing = await fonts.list();
		if (existing.length >= MAX_INSTANCE_FONTS) {
			throw new MaxInstanceFontsError(MAX_INSTANCE_FONTS);
		}
		const families = existing.map((row) => row.family);
		const upload = Buffer.from(body.file, 'base64');
		const checked = validateFont(upload, families);
		if (!checked.ok) {
			throw InputValidationError.fromCode('file', checked.reason);
		}
		const sanitized = await sanitizeFont(upload);
		if (!sanitized.ok) {
			Logger.info({detail: sanitized.detail}, 'ots-sanitize refused an uploaded font');
			throw InputValidationError.fromCode('file', ValidationErrorCodes.FONT_SANITIZER_REJECTED);
		}
		// OTS rebuilds the file and drops tables it cannot vouch for, so the rules are checked on what is stored.
		const bytes = sanitized.bytes;
		const validation = validateFont(bytes, families);
		if (!validation.ok) {
			throw InputValidationError.fromCode('file', validation.reason);
		}
		const fontId = await snowflakeService.generate();
		const row: CosmeticFontRow = {
			scope: INSTANCE_SCOPE,
			font_id: fontId,
			display_name: body.display_name,
			family: validation.family,
			hash: md5Short(bytes),
			format: validation.format,
			size_bytes: bytes.length,
			licence: licence.licence,
			licence_url: licence.licence_url,
			attribution: licence.attribution,
			created_at: new Date(),
			available: true,
			version: 1,
		};
		await storageService.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: cosmeticFontStorageKey(row),
			body: bytes,
			contentType: FONT_CONTENT_TYPES[row.format],
		});
		try {
			await fonts.create(row);
		} catch (error) {
			Logger.error({error, fontId: fontId.toString()}, 'Failed to persist cosmetic font; removing its file');
			await storageService.deleteObject(Config.s3.buckets.cdn, cosmeticFontStorageKey(row)).catch(() => {});
			throw error;
		}
		return mapCosmeticFontToAdminResponse(row);
	}

	/**
	 * Changes a font's metadata, or disables (`available: false`) or re-enables it. This process forgets its cached
	 * row at once; other API processes follow within the member view's cache time (10 s).
	 */
	async updateFont(fontId: bigint, body: CosmeticFontUpdateRequest): Promise<AdminCosmeticFontResponse> {
		const updated = await this.deps.fonts.update(fontId, body);
		forgetCachedCosmeticFont(fontId);
		if (!updated) throw new UnknownCosmeticFontError();
		return mapCosmeticFontToAdminResponse(updated);
	}

	/**
	 * Deletes a font: hidden first (so no new wear passes the check, and this process forgets it at once), then a
	 * clearing job takes it off every wearer through `font_wearers` and only then deletes the file and the row
	 * (`finishFontDeletion`). The job runs `FONT_DELETION_DELAY_MS` later: other API processes may serve the font as
	 * available from their cache for `FONT_CACHE_TTL_MS`, and a client told so must still find the file. A font
	 * already hidden is accepted (a deletion not finished yet, or one whose job gave up): the job is queued again.
	 */
	async deleteFont(fontId: bigint): Promise<void> {
		const {fonts} = this.deps;
		const current = await fonts.get(fontId);
		if (!current) throw new UnknownCosmeticFontError();
		if (current.available) await fonts.update(fontId, {available: false});
		forgetCachedCosmeticFont(fontId);
		await enqueueClear({kind: 'font_deleted', fontId}, {runAt: new Date(Date.now() + FONT_DELETION_DELAY_MS)});
	}

	private async requireGuild(guildId: GuildID): Promise<void> {
		if (guildId === INSTANCE_SCOPE || !(await this.deps.guildRepository.findUnique(guildId))) {
			throw new UnknownGuildError();
		}
	}

	private async listAvailable(guildId: bigint): Promise<Array<NameplateRow>> {
		return (await this.deps.nameplates.listByGuild(guildId)).filter((row) => row.available);
	}

	/** Admins see each banner's uploader and wearer count, whatever community owns it. */
	private async withExtras(rows: Array<NameplateRow>): Promise<Array<NameplateResponse>> {
		const creatorIds = [...new Set(rows.map((row) => createUserID(row.creator_id)))];
		const [users, wornBy] = await Promise.all([
			this.deps.userCacheService.getUserPartialResponses(creatorIds, createRequestCache()),
			Promise.all(rows.map((row) => this.deps.nameplates.countWearers(row.nameplate_id))),
		]);
		return rows.map((row, index) =>
			mapNameplateToResponse(row, {
				user: users.get(createUserID(row.creator_id)),
				wornBy: wornBy[index],
				available: row.available,
			}),
		);
	}
}

/** The three licence fields, trimmed; a missing or blank one is FONT_LICENCE_REQUIRED, a bad URL INVALID_URL_FORMAT. */
function requireLicenceFields(body: CosmeticFontCreateRequest): Record<(typeof LICENCE_FIELDS)[number], string> {
	const values = {} as Record<(typeof LICENCE_FIELDS)[number], string>;
	for (const field of LICENCE_FIELDS) {
		const value = body[field]?.trim() ?? '';
		if (value.length === 0) {
			throw InputValidationError.fromCode(field, ValidationErrorCodes.FONT_LICENCE_REQUIRED);
		}
		values[field] = value;
	}
	if (!URLType.safeParse(values.licence_url).success) {
		throw InputValidationError.fromCode('licence_url', ValidationErrorCodes.INVALID_URL_FORMAT);
	}
	return values;
}
