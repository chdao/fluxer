// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import type {CosmeticsService} from '@app/api/cosmetics/CosmeticsService';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {jsonAssetBodyLimit, RequestBodyLimit} from '@app/api/middleware/RequestBodyLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {GuildIdParam, GuildIdUserIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {
	CosmeticsCatalogueResponse,
	GuildIdNameplateIdParam,
	MemberCosmeticsResetRequest,
	MemberCosmeticsUpdateRequest,
	NameplateCreateRequest,
	NameplateListResponse,
	NameplateResponse,
	NameplateUpdateRequest,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';

/** Member cosmetics routes (spec 5.4). */
export function CosmeticsController(app: HonoApp) {
	app.get(
		'/cosmetics/catalogue',
		RateLimitMiddleware(RateLimitConfigs.COSMETICS_CATALOGUE),
		LoginRequired,
		OpenAPI({
			operationId: 'get_cosmetics_catalogue',
			summary: 'Get the cosmetics catalogue',
			description:
				'The instance name banners and name fonts anyone may wear, and the default community banner limits. Fetched when a picker opens or an unknown font id is met; not a capability probe (read features.member_cosmetics in /.well-known/fluxer). There is no event for changes.',
			responseSchema: CosmeticsCatalogueResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const service: CosmeticsService = ctx.get('cosmeticsService');
			return ctx.json(await service.getCatalogue());
		},
	);
	app.get(
		'/guilds/:guild_id/nameplates',
		RateLimitMiddleware(RateLimitConfigs.NAMEPLATE_LIST),
		LoginRequired,
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'list_guild_nameplates',
			summary: 'List guild name banners',
			description:
				'List the name banners a community owns, with their uploader and how many memberships wear each. Requires guild membership.',
			responseSchema: NameplateListResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const service: CosmeticsService = ctx.get('cosmeticsService');
			return ctx.json(await service.listGuildNameplates(guildId, ctx.get('user').id));
		},
	);
	app.post(
		'/guilds/:guild_id/nameplates',
		RequestBodyLimit(jsonAssetBodyLimit({nameplate: 1})),
		RateLimitMiddleware(RateLimitConfigs.NAMEPLATE_UPLOAD),
		LoginRequired,
		Validator('param', GuildIdParam),
		Validator('json', NameplateCreateRequest),
		OpenAPI({
			operationId: 'create_guild_nameplate',
			summary: 'Create guild name banner',
			description:
				'Upload a name banner to the community. Requires create_expressions permission. The image (PNG, JPEG, WebP, GIF or a still APNG, at least 320x64; an animated APNG is refused, animate with GIF or WebP) is stored as a 640x128 WebP; the image cannot be changed afterwards.',
			requestSchema: NameplateCreateRequest,
			responseSchema: NameplateResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const {name, image} = ctx.req.valid('json');
			const service: CosmeticsService = ctx.get('cosmeticsService');
			const created = await service.createGuildNameplate(
				guildId,
				ctx.get('user').id,
				{name, image},
				ctx.get('auditLogReason') ?? null,
			);
			return ctx.json(created);
		},
	);
	app.patch(
		'/guilds/:guild_id/nameplates/:nameplate_id',
		RateLimitMiddleware(RateLimitConfigs.NAMEPLATE_UPDATE),
		LoginRequired,
		Validator('param', GuildIdNameplateIdParam),
		Validator('json', NameplateUpdateRequest),
		OpenAPI({
			operationId: 'update_guild_nameplate',
			summary: 'Rename guild name banner',
			description:
				'Rename a name banner. The uploader needs create_expressions permission; anyone else needs manage_expressions. Only the name can change.',
			requestSchema: NameplateUpdateRequest,
			responseSchema: NameplateResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const {guild_id, nameplate_id} = ctx.req.valid('param');
			const service: CosmeticsService = ctx.get('cosmeticsService');
			const renamed = await service.renameGuildNameplate(
				createGuildID(guild_id),
				nameplate_id,
				ctx.get('user').id,
				ctx.req.valid('json').name,
				ctx.get('auditLogReason') ?? null,
			);
			return ctx.json(renamed);
		},
	);
	app.delete(
		'/guilds/:guild_id/nameplates/:nameplate_id',
		RateLimitMiddleware(RateLimitConfigs.NAMEPLATE_DELETE),
		LoginRequired,
		Validator('param', GuildIdNameplateIdParam),
		OpenAPI({
			operationId: 'delete_guild_nameplate',
			summary: 'Delete guild name banner',
			description:
				'Delete a name banner. The uploader needs create_expressions permission; anyone else needs manage_expressions. Members wearing it lose it, and its image is removed.',
			responseSchema: null,
			statusCode: 204,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const {guild_id, nameplate_id} = ctx.req.valid('param');
			const service: CosmeticsService = ctx.get('cosmeticsService');
			await service.deleteGuildNameplate(createGuildID(guild_id), nameplate_id, {
				kind: 'member',
				userId: ctx.get('user').id,
				auditLogReason: ctx.get('auditLogReason') ?? null,
			});
			return ctx.body(null, 204);
		},
	);
	app.put(
		'/guilds/:guild_id/members/@me/cosmetics',
		RateLimitMiddleware(RateLimitConfigs.MEMBER_COSMETICS_UPDATE),
		LoginRequired,
		Validator('param', GuildIdParam),
		Validator('json', MemberCosmeticsUpdateRequest),
		OpenAPI({
			operationId: 'update_my_guild_member_cosmetics',
			summary: 'Update my name banner and font in a guild',
			description:
				'Choose the name banner (an instance banner, or a banner of a community you are a member of) and the instance name font you wear in this guild. An omitted field is unchanged; null removes it.',
			requestSchema: MemberCosmeticsUpdateRequest,
			responseSchema: GuildMemberResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const body = ctx.req.valid('json');
			const service: CosmeticsService = ctx.get('cosmeticsService');
			const member = await service.updateMyCosmetics(guildId, ctx.get('user').id, {
				nameplateId: body.nameplate_id,
				nameFontId: body.name_font_id,
			});
			return ctx.json(member);
		},
	);
	app.delete(
		'/guilds/:guild_id/members/:user_id/cosmetics',
		RateLimitMiddleware(RateLimitConfigs.GUILD_MEMBER_UPDATE),
		LoginRequired,
		Validator('param', GuildIdUserIdParam),
		Validator('json', MemberCosmeticsResetRequest),
		OpenAPI({
			operationId: 'reset_guild_member_cosmetics',
			summary: 'Reset a member name banner and font',
			description:
				'Remove the name banner and/or name font a member wears in this guild. Requires manage_nicknames permission and a role above the member. An empty body removes both.',
			requestSchema: MemberCosmeticsResetRequest,
			responseSchema: null,
			statusCode: 204,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const {guild_id, user_id} = ctx.req.valid('param');
			const body = ctx.req.valid('json');
			const both = body.nameplate === undefined && body.name_font === undefined;
			const service: CosmeticsService = ctx.get('cosmeticsService');
			await service.resetCosmetics(
				createGuildID(guild_id),
				createUserID(user_id),
				ctx.get('user').id,
				{nameplate: both || body.nameplate === true, nameFont: both || body.name_font === true},
				ctx.get('auditLogReason') ?? null,
			);
			return ctx.body(null, 204);
		},
	);
}
