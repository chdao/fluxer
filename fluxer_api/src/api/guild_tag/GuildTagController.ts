// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID} from '@app/api/BrandedTypes';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {getGuildTagService} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {
	GuildTagCardResponse,
	GuildTagResponse,
	GuildTagSetRequest,
	GuildTagWearRequest,
	GuildTagWearResponse,
} from '@fluxer/schema/src/domains/guild/GuildTagSchemas';

/** Community tags (charles/fluxer-native#1530). The wire contract: `packages/constants/fixtures/guild_tags/README.md`. */
export function GuildTagController(app: HonoApp) {
	app.put(
		'/guilds/:guild_id/tag',
		RateLimitMiddleware(RateLimitConfigs.GUILD_TAG_UPDATE),
		LoginRequired,
		Validator('param', GuildIdParam),
		Validator('json', GuildTagSetRequest),
		OpenAPI({
			operationId: 'set_guild_tag',
			summary: 'Set guild tag',
			description:
				"Set the community's whole tag: a text of 1 to 4 letters or digits (NFKC, no spaces, punctuation or emoji), an optional badge (one of this community's custom emoji, or a Unicode emoji) and an optional non-expiring invite for the tag card. Members may then wear it after their name. Sends GUILD_UPDATE and GUILD_TAG_UPDATE to the community. Requires manage_guild permission. Only on instances with features.guild_tags.",
			requestSchema: GuildTagSetRequest,
			responseSchema: GuildTagResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const tag = await getGuildTagService().setGuildTag({
				userId: ctx.get('user').id,
				guildId,
				body: ctx.req.valid('json'),
				auditLogReason: ctx.get('auditLogReason') ?? null,
			});
			return ctx.json(tag);
		},
	);
	app.delete(
		'/guilds/:guild_id/tag',
		RateLimitMiddleware(RateLimitConfigs.GUILD_TAG_UPDATE),
		LoginRequired,
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'delete_guild_tag',
			summary: 'Delete guild tag',
			description:
				"Remove the community's tag; its wearers lose it. Sends GUILD_UPDATE and GUILD_TAG_UPDATE (tag null) to the community. Answers 204 also when there was none. Requires manage_guild permission.",
			responseSchema: null,
			statusCode: 204,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			await getGuildTagService().deleteGuildTag({
				userId: ctx.get('user').id,
				guildId,
				auditLogReason: ctx.get('auditLogReason') ?? null,
			});
			return ctx.body(null, 204);
		},
	);
	app.put(
		'/users/@me/guild-tag',
		RateLimitMiddleware(RateLimitConfigs.GUILD_TAG_WEAR),
		LoginRequired,
		Validator('json', GuildTagWearRequest),
		OpenAPI({
			operationId: 'wear_guild_tag',
			summary: 'Wear a guild tag',
			description:
				'Choose the community whose tag you wear after your name everywhere (one at a time), or null for none. You must be a member and the community must have a tag. Putting one on is refused with MISSING_PERMISSIONS when feature_guild_tags is 0 for you or your account has the trait no_guild_tag; taking it off is always allowed. Wearing a tag shows everyone who can see you that you are a member of that community.',
			requestSchema: GuildTagWearRequest,
			responseSchema: GuildTagWearResponse,
			statusCode: 200,
			security: ['bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const {guild_id} = ctx.req.valid('json');
			const result = await getGuildTagService().wear(
				ctx.get('user'),
				guild_id === null ? null : createGuildID(guild_id),
			);
			return ctx.json(result);
		},
	);
	app.get(
		'/users/@me/guild-tag',
		RateLimitMiddleware(RateLimitConfigs.GUILD_TAG_GET),
		LoginRequired,
		OpenAPI({
			operationId: 'get_my_guild_tag',
			summary: 'Get my guild tag',
			description: 'The community tag you wear now, or null.',
			responseSchema: GuildTagWearResponse,
			statusCode: 200,
			security: ['bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			return ctx.json(await getGuildTagService().getWorn(ctx.get('user').id));
		},
	);
	app.get(
		'/guild-tags/:guild_id',
		RateLimitMiddleware(RateLimitConfigs.GUILD_TAG_CARD),
		LoginRequired,
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'get_guild_tag_card',
			summary: 'Get guild tag card',
			description:
				'What any logged-in user may see of a community that has a tag: its name, icon (answered as the guild object answers it), tag and, when set, the invite it offers. UNKNOWN_GUILD, the same answer, when there is no such community, when it has no tag, and when it is unavailable (withheld by an enforcement, or its deletion pending).',
			responseSchema: GuildTagCardResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			return ctx.json(await getGuildTagService().getCard(guildId));
		},
	);
}
