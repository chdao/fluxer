// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID} from '@app/api/BrandedTypes';
import type {CosmeticsService} from '@app/api/cosmetics/CosmeticsService';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {jsonAssetBodyLimit, RequestBodyLimit} from '@app/api/middleware/RequestBodyLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {
	GuildIdNameplateIdParam,
	NameplateCreateRequest,
	NameplateListResponse,
	NameplateResponse,
	NameplateUpdateRequest,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';

/** Member cosmetics routes (spec 5.4). */
export function CosmeticsController(app: HonoApp) {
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
				'Upload a name banner to the community. Requires create_expressions permission. The image (PNG, JPEG, WebP, GIF or APNG, at least 320x64) is stored as a 640x128 WebP; the image cannot be changed afterwards.',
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
}
