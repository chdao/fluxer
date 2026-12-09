// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import type {CosmeticsCaller, CosmeticsService} from '@app/api/cosmetics/CosmeticsService';
import {personalPresetsOf} from '@app/api/cosmetics/PersonalPresets';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {getRateLimitClientId, RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {jsonAssetBodyLimit, RequestBodyLimit} from '@app/api/middleware/RequestBodyLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {GuildIdParam, GuildIdUserIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {
	CosmeticsCatalogueResponse,
	CosmeticsEverywhereResponse,
	GuildIdNameplateIdParam,
	MemberCosmeticsResetRequest,
	MemberCosmeticsUpdateRequest,
	MyGuildCosmeticsResponse,
	memberCosmeticsUpdateRequestFor,
	NameplateBlocklistRequest,
	NameplateBlocklistResponse,
	NameplateCreateRequest,
	NameplateListResponse,
	NameplateResponse,
	NameplateUpdateRequest,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {Context} from 'hono';

/** The signed-in user, and the key their per-minute wear limits count under (as the route limits count). */
function cosmeticsCaller(ctx: Context<HonoEnv>): CosmeticsCaller {
	return {user: ctx.get('user'), rateLimitClientId: getRateLimitClientId(ctx)};
}

/**
 * The update body as the signed-in user may send it: of the personal preset codes, only their own (`PersonalPresets`).
 * Any other personal code is refused by the validator exactly as text that is no code at all.
 */
function updateRequestForCaller(ctx: Context<HonoEnv>): typeof MemberCosmeticsUpdateRequest {
	return memberCosmeticsUpdateRequestFor(personalPresetsOf(ctx.get('user').id));
}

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
				'The instance name banners and name fonts anyone may wear, the default community banner limits, and the personal preset codes you may wear (personal_presets). Fetched when a picker opens or an unknown font id is met; not a capability probe (read features.member_cosmetics in /.well-known/fluxer). There is no event for changes.',
			responseSchema: CosmeticsCatalogueResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const service: CosmeticsService = ctx.get('cosmeticsService');
			return ctx.json(await service.getCatalogue(ctx.get('user').id));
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
		RateLimitMiddleware(RateLimitConfigs.NAMEPLATE_UPLOAD_PER_USER),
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
		Validator('json', MemberCosmeticsUpdateRequest, {schemaFor: updateRequestForCaller}),
		OpenAPI({
			operationId: 'update_my_guild_member_cosmetics',
			summary: 'Update my name banner and font in a guild',
			description:
				'Choose the name banner (an instance banner, or a banner of a community you are a member of), your personal banner and the instance name font you wear in this guild. Where the guild displays personal banners, the personal banner is shown and the name banner is the fallback; where it does not, the name banner is shown (the personal choice is still saved). flag is a flag banner code (when features.flag_banners is true) that clients draw beside the name; it never changes the name banner, and where the guild hides flag banners it is saved but not shown. preset is a built-in name banner code (when features.preset_banners is true) that clients draw from a recipe they ship; it never changes nameplate either. A member wears at most one of flag and preset: a preset code removes the flag, a flag code removes the preset, and both codes in one request are refused. An omitted field is unchanged; null removes it.',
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
			const member = await service.updateMyCosmetics(guildId, cosmeticsCaller(ctx), {
				nameplateId: body.nameplate_id,
				nameFontId: body.name_font_id,
				personalNameplateId: body.personal_nameplate_id,
				flag: body.flag,
				preset: body.preset,
			});
			return ctx.json(member);
		},
	);
	app.get(
		'/guilds/:guild_id/members/@me/cosmetics',
		RateLimitMiddleware(RateLimitConfigs.MY_GUILD_COSMETICS_GET),
		LoginRequired,
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'get_my_guild_member_cosmetics',
			summary: 'Get my name banner and font choices in a guild',
			description:
				'Your own choices in this guild, including those the member object does not show: the name banner (the fallback where personal banners are not displayed), the personal banner, the name font, whether a personal banner is displayed here, and the personal preset codes you may wear (personal_presets). Requires guild membership.',
			responseSchema: MyGuildCosmeticsResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const service: CosmeticsService = ctx.get('cosmeticsService');
			return ctx.json(await service.getMyGuildCosmetics(guildId, ctx.get('user').id));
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
				'Remove the name banners, name font and/or flag banner a member wears in this guild. nameplate removes the name banner, the personal banner and the preset banner; personal_nameplate removes only the personal banner; flag removes the flag banner. Requires manage_nicknames permission and a role above the member. An empty body removes everything.',
			requestSchema: MemberCosmeticsResetRequest,
			responseSchema: null,
			statusCode: 204,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const {guild_id, user_id} = ctx.req.valid('param');
			const body = ctx.req.valid('json');
			// An empty body takes off everything: both banner slots, the font and the flag banner.
			const all =
				body.nameplate === undefined &&
				body.name_font === undefined &&
				body.personal_nameplate === undefined &&
				body.flag === undefined;
			const service: CosmeticsService = ctx.get('cosmeticsService');
			await service.resetCosmetics(
				createGuildID(guild_id),
				createUserID(user_id),
				ctx.get('user').id,
				{
					nameplate: all || body.nameplate === true,
					nameFont: all || body.name_font === true,
					personalNameplate: all || body.personal_nameplate === true,
					flag: all || body.flag === true,
				},
				ctx.get('auditLogReason') ?? null,
			);
			return ctx.body(null, 204);
		},
	);
	app.put(
		'/users/@me/cosmetics/everywhere',
		RateLimitMiddleware(RateLimitConfigs.MEMBER_COSMETICS_EVERYWHERE),
		LoginRequired,
		Validator('json', MemberCosmeticsUpdateRequest, {schemaFor: updateRequestForCaller}),
		OpenAPI({
			operationId: 'update_my_cosmetics_everywhere',
			summary: 'Use my name banner and font in all my guilds',
			description:
				'Apply a name banner, personal banner and/or name font to every guild you are currently a member of, and keep it as your default: a guild you join or create later wears it too, each field checked there as a save would be (a field the guild refuses is left off). Choosing in one guild afterwards changes only that guild. Guilds that block a chosen banner are skipped; guilds that do not display personal banners are written but show the name banner (hidden_count). A flag banner alone skips no guild. A request with both a flag and a preset code is refused. An omitted field is unchanged; null removes it everywhere. The changes are applied shortly after the response.',
			requestSchema: MemberCosmeticsUpdateRequest,
			responseSchema: CosmeticsEverywhereResponse,
			statusCode: 202,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const body = ctx.req.valid('json');
			const service: CosmeticsService = ctx.get('cosmeticsService');
			const counts = await service.setCosmeticsEverywhere(cosmeticsCaller(ctx), {
				nameplateId: body.nameplate_id,
				nameFontId: body.name_font_id,
				personalNameplateId: body.personal_nameplate_id,
				flag: body.flag,
				preset: body.preset,
			});
			return ctx.json(counts, 202);
		},
	);
	app.get(
		'/guilds/:guild_id/nameplate-blocklist',
		RateLimitMiddleware(RateLimitConfigs.NAMEPLATE_BLOCKLIST_GET),
		LoginRequired,
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'get_guild_nameplate_blocklist',
			summary: 'Get guild name banner blocklist',
			description:
				'List the name banners from other communities that this guild refuses. Requires manage_guild permission.',
			responseSchema: NameplateBlocklistResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const service: CosmeticsService = ctx.get('cosmeticsService');
			return ctx.json(await service.getNameplateBlocklist(guildId, ctx.get('user').id));
		},
	);
	app.put(
		'/guilds/:guild_id/nameplate-blocklist',
		RateLimitMiddleware(RateLimitConfigs.NAMEPLATE_BLOCKLIST_UPDATE),
		LoginRequired,
		Validator('param', GuildIdParam),
		Validator('json', NameplateBlocklistRequest),
		OpenAPI({
			operationId: 'update_guild_nameplate_blocklist',
			summary: 'Update guild name banner blocklist',
			description:
				'Replace the list of name banners this guild refuses (at most 200). Members wearing a newly blocked banner here lose it, and nobody can wear it here until it is unblocked. Requires manage_guild permission.',
			requestSchema: NameplateBlocklistRequest,
			responseSchema: NameplateBlocklistResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const service: CosmeticsService = ctx.get('cosmeticsService');
			const updated = await service.updateNameplateBlocklist(
				guildId,
				ctx.get('user').id,
				ctx.req.valid('json').nameplate_ids,
				ctx.get('auditLogReason') ?? null,
			);
			return ctx.json(updated);
		},
	);
}
