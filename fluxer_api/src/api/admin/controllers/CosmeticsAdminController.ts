// SPDX-License-Identifier: AGPL-3.0-or-later

import {AdminAuditReadActions} from '@app/api/admin/AdminAuditActions';
import {recordAdminRead, recordAdminWrite} from '@app/api/admin/AdminAuditRecorder';
import {createGuildID} from '@app/api/BrandedTypes';
import {requireAdminACL} from '@app/api/middleware/AdminMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {jsonAssetBodyLimit, RequestBodyLimit} from '@app/api/middleware/RequestBodyLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {createNameplateStillsBackfill} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import {AdminRateLimitConfigs} from '@app/api/rate_limit_configs/AdminRateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {FONT_MAX_BYTES} from '@fluxer/constants/src/CosmeticsConstants';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {
	AdminCosmeticFontListResponse,
	AdminCosmeticFontResponse,
	AdminNameplateStillsBackfillProgress,
	AdminNameplateStillsBackfillTriggerResponse,
	CosmeticFontCreateRequest,
	CosmeticFontIdParam,
	CosmeticFontUpdateRequest,
	GuildIdNameplateIdParam,
	NameplateCreateRequest,
	NameplateIdParam,
	NameplateListResponse,
	NameplateResponse,
	NameplateUpdateRequest,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {base64LengthForBytes} from '@fluxer/schema/src/primitives/FileValidators';

/** A font upload body: the file (up to twice the font limit, so the validator names an oversize file) and fields. */
const FONT_UPLOAD_BODY_LIMIT = base64LengthForBytes(2 * FONT_MAX_BYTES) + 64 * 1024;
/** Admins call these with an admin API key, or with the session token of a user who has admin:authenticate. */
const SECURITY: Array<'adminApiKey' | 'sessionToken'> = ['adminApiKey', 'sessionToken'];
const BANNER_IMAGE_RULES =
	'The image (PNG, JPEG, WebP, GIF or a still APNG, at least 320x64; an animated APNG is refused, animate with GIF or WebP) is stored as a 640x128 WebP and cannot be changed afterwards.';
const FONT_CACHE_NOTE =
	'This API process forgets the font at once; other API processes stop showing it on members within 10 seconds.';

/** Instance cosmetics and any community's banners (spec 5.4 "Admin routes"). */
export function CosmeticsAdminController(app: HonoApp) {
	app.get(
		'/admin/cosmetics/nameplates',
		RateLimitMiddleware(AdminRateLimitConfigs.ADMIN_LOOKUP),
		requireAdminACL(AdminACLs.COSMETICS_LIST),
		OpenAPI({
			operationId: 'list_admin_cosmetic_nameplates',
			summary: 'List instance name banners',
			description:
				'Lists the instance name banners (guild_id null) with their uploader and how many memberships wear each. Requires COSMETICS_LIST permission.',
			responseSchema: NameplateListResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const response = await ctx.get('adminService').cosmeticsService.listInstanceNameplates();
			await recordAdminRead(ctx, {
				targetType: 'nameplate',
				targetId: 0n,
				action: AdminAuditReadActions.LIST_COSMETIC_NAMEPLATES,
				metadata: {result_count: response.length},
			});
			return ctx.json(response);
		},
	);
	app.post(
		'/admin/cosmetics/nameplates',
		RequestBodyLimit(jsonAssetBodyLimit({nameplate: 1})),
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.COSMETICS_CREATE),
		Validator('json', NameplateCreateRequest),
		OpenAPI({
			operationId: 'create_admin_cosmetic_nameplate',
			summary: 'Create instance name banner',
			description: `Uploads a name banner every member of the instance may wear. ${BANNER_IMAGE_RULES} The instance holds at most 200 banners (MAX_GUILD_NAMEPLATES). Creates audit log entry. Requires COSMETICS_CREATE permission.`,
			responseSchema: NameplateResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const banner = await ctx
				.get('adminService')
				.cosmeticsService.createInstanceNameplate(ctx.get('adminUserId'), ctx.req.valid('json'));
			await recordAdminWrite(ctx, {
				targetType: 'nameplate',
				targetId: BigInt(banner.id),
				action: 'create_cosmetic_nameplate',
				metadata: {name: banner.name, animated: banner.animated},
			});
			return ctx.json(banner);
		},
	);
	app.patch(
		'/admin/cosmetics/nameplates/:nameplate_id',
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.COSMETICS_UPDATE),
		Validator('param', NameplateIdParam),
		Validator('json', NameplateUpdateRequest),
		OpenAPI({
			operationId: 'update_admin_cosmetic_nameplate',
			summary: 'Rename instance name banner',
			description:
				'Renames an instance name banner; its image never changes. Creates audit log entry. Requires COSMETICS_UPDATE permission.',
			responseSchema: NameplateResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {nameplate_id: nameplateId} = ctx.req.valid('param');
			const {name} = ctx.req.valid('json');
			const banner = await ctx.get('adminService').cosmeticsService.renameInstanceNameplate(nameplateId, name);
			await recordAdminWrite(ctx, {
				targetType: 'nameplate',
				targetId: nameplateId,
				action: 'update_cosmetic_nameplate',
				metadata: {name},
			});
			return ctx.json(banner);
		},
	);
	app.post(
		'/admin/cosmetics/nameplate-stills/backfill',
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.COSMETICS_UPDATE),
		OpenAPI({
			operationId: 'backfill_admin_nameplate_stills',
			summary: 'Backfill name banner stills',
			description:
				'Starts the one-off backfill of name banner stills: every animated banner (instance, community and personal) stored before banners kept their first frame as a still gets one, made from its stored animation exactly as an upload makes it. Answers at once: a background job works through the banners a page at a time. accepted is false, and nothing changes, while a run is already moving; a run that stopped moving for 5 minutes (its job was lost to a restart) is resumed where it stopped. Banners that have a still are skipped, so it is safe to run again. Until a banner has its still, the media proxy keeps cutting it from the animation. Read the progress with the GET of the same path. Creates audit log entry. Requires COSMETICS_UPDATE permission.',
			responseSchema: AdminNameplateStillsBackfillTriggerResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const result = await createNameplateStillsBackfill().trigger();
			await recordAdminWrite(ctx, {
				targetType: 'nameplate',
				targetId: 0n,
				action: 'backfill_nameplate_stills',
				metadata: {accepted: result.accepted},
			});
			return ctx.json(result satisfies AdminNameplateStillsBackfillTriggerResponse);
		},
	);
	app.get(
		'/admin/cosmetics/nameplate-stills/backfill',
		RateLimitMiddleware(AdminRateLimitConfigs.ADMIN_LOOKUP),
		requireAdminACL(AdminACLs.COSMETICS_LIST),
		OpenAPI({
			operationId: 'get_admin_nameplate_stills_backfill',
			summary: 'Get name banner stills backfill progress',
			description:
				'The progress of the name banner stills backfill: its state (idle, running or done) and how many animated banners it has looked at, given a still, skipped (a still already, or no longer available) and failed. Requires COSMETICS_LIST permission.',
			responseSchema: AdminNameplateStillsBackfillProgress,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const progress = await createNameplateStillsBackfill().progress();
			await recordAdminRead(ctx, {
				targetType: 'nameplate',
				targetId: 0n,
				action: AdminAuditReadActions.GET_NAMEPLATE_STILLS_BACKFILL,
				metadata: {state: progress.state},
			});
			return ctx.json(progress satisfies AdminNameplateStillsBackfillProgress);
		},
	);
	app.delete(
		'/admin/cosmetics/nameplates/:nameplate_id',
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.COSMETICS_DELETE),
		Validator('param', NameplateIdParam),
		OpenAPI({
			operationId: 'delete_admin_cosmetic_nameplate',
			summary: 'Delete instance name banner',
			description:
				'Deletes an instance name banner. It is hidden at once; a background job takes it off every member wearing it, then removes its image. Creates audit log entry. Requires COSMETICS_DELETE permission.',
			responseSchema: null,
			statusCode: 204,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {nameplate_id: nameplateId} = ctx.req.valid('param');
			await ctx.get('adminService').cosmeticsService.deleteInstanceNameplate(nameplateId);
			await recordAdminWrite(ctx, {
				targetType: 'nameplate',
				targetId: nameplateId,
				action: 'delete_cosmetic_nameplate',
			});
			return ctx.body(null, 204);
		},
	);
	app.get(
		'/admin/cosmetics/fonts',
		RateLimitMiddleware(AdminRateLimitConfigs.ADMIN_LOOKUP),
		requireAdminACL(AdminACLs.COSMETICS_LIST),
		OpenAPI({
			operationId: 'list_admin_cosmetic_fonts',
			summary: 'List instance name fonts',
			description:
				'Lists every instance name font, disabled ones included, with its family, licence and file hash. Requires COSMETICS_LIST permission.',
			responseSchema: AdminCosmeticFontListResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const response = await ctx.get('adminService').cosmeticsService.listFonts();
			await recordAdminRead(ctx, {
				targetType: 'cosmetic_font',
				targetId: 0n,
				action: AdminAuditReadActions.LIST_COSMETIC_FONTS,
				metadata: {result_count: response.length},
			});
			return ctx.json(response);
		},
	);
	app.post(
		'/admin/cosmetics/fonts',
		RequestBodyLimit(FONT_UPLOAD_BODY_LIMIT),
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.COSMETICS_CREATE),
		Validator('json', CosmeticFontCreateRequest),
		OpenAPI({
			operationId: 'create_admin_cosmetic_font',
			summary: 'Create instance name font',
			description:
				'Uploads a name font members may use for their name in member lists. The file must be a static TrueType or CFF OpenType font of at most 1 MiB with a family and a PostScript name; each refused rule is INVALID_FORM_BODY with a FONT_* code on file. licence, licence_url and attribution are required (FONT_LICENCE_REQUIRED). The file then goes through the OpenType Sanitizer (FONT_SANITIZER_REJECTED when it refuses it), and the sanitised file is what is stored. The instance holds at most 24 fonts (MAX_INSTANCE_FONTS). Creates audit log entry. Requires COSMETICS_CREATE permission.',
			responseSchema: AdminCosmeticFontResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const font = await ctx.get('adminService').cosmeticsService.createFont(ctx.req.valid('json'));
			await recordAdminWrite(ctx, {
				targetType: 'cosmetic_font',
				targetId: BigInt(font.id),
				action: 'create_cosmetic_font',
				metadata: {family: font.family, format: font.format, licence: font.licence},
			});
			return ctx.json(font);
		},
	);
	app.patch(
		'/admin/cosmetics/fonts/:font_id',
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.COSMETICS_UPDATE),
		Validator('param', CosmeticFontIdParam),
		Validator('json', CosmeticFontUpdateRequest),
		OpenAPI({
			operationId: 'update_admin_cosmetic_font',
			summary: 'Update instance name font',
			description: `Changes a font's display name and licence fields, or disables (available false) or re-enables it. The file, family and format never change. A disabled font is hidden from pickers and from every member wearing it. ${FONT_CACHE_NOTE} Creates audit log entry. Requires COSMETICS_UPDATE permission.`,
			responseSchema: AdminCosmeticFontResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {font_id: fontId} = ctx.req.valid('param');
			const body = ctx.req.valid('json');
			const font = await ctx.get('adminService').cosmeticsService.updateFont(fontId, body);
			await recordAdminWrite(ctx, {
				targetType: 'cosmetic_font',
				targetId: fontId,
				action: 'update_cosmetic_font',
				metadata: {fields: Object.keys(body).sort().join(','), available: font.available},
			});
			return ctx.json(font);
		},
	);
	app.delete(
		'/admin/cosmetics/fonts/:font_id',
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.COSMETICS_DELETE),
		Validator('param', CosmeticFontIdParam),
		OpenAPI({
			operationId: 'delete_admin_cosmetic_font',
			summary: 'Delete instance name font',
			description: `Deletes a name font and its file. A background job takes it off every member wearing it. ${FONT_CACHE_NOTE} Creates audit log entry. Requires COSMETICS_DELETE permission.`,
			responseSchema: null,
			statusCode: 204,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {font_id: fontId} = ctx.req.valid('param');
			await ctx.get('adminService').cosmeticsService.deleteFont(fontId);
			await recordAdminWrite(ctx, {targetType: 'cosmetic_font', targetId: fontId, action: 'delete_cosmetic_font'});
			return ctx.body(null, 204);
		},
	);
	app.get(
		'/admin/guilds/:guild_id/nameplates',
		RateLimitMiddleware(AdminRateLimitConfigs.ADMIN_LOOKUP),
		requireAdminACL(AdminACLs.ASSET_PURGE),
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'list_admin_guild_nameplates',
			summary: 'List guild name banners',
			description:
				'Lists the name banners a community owns, with their uploader and how many memberships wear each. Requires ASSET_PURGE permission.',
			responseSchema: NameplateListResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const response = await ctx.get('adminService').cosmeticsService.listGuildNameplates(guildId);
			await recordAdminRead(ctx, {
				targetType: 'guild',
				targetId: guildId,
				action: AdminAuditReadActions.LIST_GUILD_NAMEPLATES,
				metadata: {result_count: response.length},
			});
			return ctx.json(response);
		},
	);
	app.delete(
		'/admin/guilds/:guild_id/nameplates/:nameplate_id',
		RateLimitMiddleware(AdminRateLimitConfigs.ADMIN_GUILD_MODIFY),
		requireAdminACL(AdminACLs.ASSET_PURGE),
		Validator('param', GuildIdNameplateIdParam),
		OpenAPI({
			operationId: 'delete_admin_guild_nameplate',
			summary: 'Delete guild name banner',
			description:
				"Removes any community's name banner. It is hidden at once; a background job takes it off every member wearing it, in every community, then removes its image. Creates audit log entry. Requires ASSET_PURGE permission.",
			responseSchema: null,
			statusCode: 204,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {guild_id, nameplate_id: nameplateId} = ctx.req.valid('param');
			const guildId = createGuildID(guild_id);
			await ctx.get('adminService').cosmeticsService.deleteGuildNameplate(guildId, nameplateId, ctx.get('adminUserId'));
			await recordAdminWrite(ctx, {
				targetType: 'guild',
				targetId: guildId,
				action: 'delete_guild_nameplate',
				metadata: {nameplate_id: nameplateId.toString()},
			});
			return ctx.body(null, 204);
		},
	);
}
