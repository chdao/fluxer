// SPDX-License-Identifier: AGPL-3.0-or-later

import {createEmojiID, createGuildID, createSoundboardSoundID} from '@app/api/BrandedTypes';
import type {SoundboardService} from '@app/api/guild/soundboard/SoundboardService';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {RequestBodyLimit} from '@app/api/middleware/RequestBodyLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {SOUNDBOARD_SOUND_MAX_BYTES} from '@fluxer/constants/src/SoundboardConstants';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {
	GuildIdSoundIdParam,
	GuildSoundboardSoundCreateRequest,
	GuildSoundboardSoundUpdateRequest,
	SoundboardDefaultSoundListResponse,
	SoundboardSoundListResponse,
	SoundboardSoundResponse,
} from '@fluxer/schema/src/domains/guild/GuildSoundboardSchemas';

function optionalEmojiId(value: bigint | null | undefined) {
	if (value === undefined) return undefined;
	return value === null ? null : createEmojiID(value);
}

// The audio arrives base64-encoded in JSON: 4/3 of the raw cap plus room for the other fields.
const SOUNDBOARD_SOUND_CREATE_MAX_BODY_BYTES = 4 * Math.ceil(SOUNDBOARD_SOUND_MAX_BYTES / 3) + 64 * 1024;

export function SoundboardController(app: HonoApp) {
	app.get(
		'/soundboard-default-sounds',
		RateLimitMiddleware(RateLimitConfigs.SOUNDBOARD_DEFAULT_SOUNDS_LIST),
		LoginRequired,
		OpenAPI({
			operationId: 'list_soundboard_default_sounds',
			summary: 'List default soundboard sounds',
			description:
				'List the built-in soundboard sounds available in every voice channel. Default sounds have no guild, no uploader, and no URL; clients play the copies bundled with the app.',
			responseSchema: SoundboardDefaultSoundListResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Voice'],
		}),
		async (ctx) => {
			const service: SoundboardService = ctx.get('soundboardService');
			return ctx.json(service.listDefaultSounds());
		},
	);
	app.get(
		'/guilds/:guild_id/soundboard-sounds',
		RateLimitMiddleware(RateLimitConfigs.GUILD_SOUNDBOARD_SOUNDS_LIST),
		LoginRequired,
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'list_guild_soundboard_sounds',
			summary: 'List guild soundboard sounds',
			description:
				'List guild soundboard sounds. Returns every soundboard sound uploaded to the guild. Requires guild membership.',
			responseSchema: SoundboardSoundListResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const userId = ctx.get('user').id;
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const service: SoundboardService = ctx.get('soundboardService');
			return ctx.json({items: await service.listSounds({userId, guildId})});
		},
	);
	app.get(
		'/guilds/:guild_id/soundboard-sounds/:sound_id',
		RateLimitMiddleware(RateLimitConfigs.GUILD_SOUNDBOARD_SOUNDS_LIST),
		LoginRequired,
		Validator('param', GuildIdSoundIdParam),
		OpenAPI({
			operationId: 'get_guild_soundboard_sound',
			summary: 'Get guild soundboard sound',
			description: 'Get a single guild soundboard sound by ID. Requires guild membership.',
			responseSchema: SoundboardSoundResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const {guild_id, sound_id} = ctx.req.valid('param');
			const userId = ctx.get('user').id;
			const guildId = createGuildID(guild_id);
			const soundId = createSoundboardSoundID(sound_id);
			const service: SoundboardService = ctx.get('soundboardService');
			return ctx.json(await service.getSound({userId, guildId, soundId}));
		},
	);
	app.post(
		'/guilds/:guild_id/soundboard-sounds',
		RequestBodyLimit(SOUNDBOARD_SOUND_CREATE_MAX_BODY_BYTES),
		RateLimitMiddleware(RateLimitConfigs.GUILD_SOUNDBOARD_SOUND_CREATE),
		LoginRequired,
		Validator('param', GuildIdParam),
		Validator('json', GuildSoundboardSoundCreateRequest),
		OpenAPI({
			operationId: 'create_guild_soundboard_sound',
			summary: 'Create guild soundboard sound',
			description:
				'Create guild soundboard sound. Requires create_expressions permission. Uploads a short MP3, OGG, M4A, or WAV clip; format, size, and duration are validated server-side.',
			requestSchema: GuildSoundboardSoundCreateRequest,
			responseSchema: SoundboardSoundResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const userId = ctx.get('user').id;
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const {name, sound, volume, emoji_id, emoji_name} = ctx.req.valid('json');
			const auditLogReason = ctx.get('auditLogReason') ?? null;
			const service: SoundboardService = ctx.get('soundboardService');
			const created = await service.createSound(
				{
					userId,
					guildId,
					name,
					sound,
					volume,
					emojiId: optionalEmojiId(emoji_id),
					emojiName: emoji_name,
				},
				auditLogReason,
			);
			return ctx.json(created);
		},
	);
	app.patch(
		'/guilds/:guild_id/soundboard-sounds/:sound_id',
		RateLimitMiddleware(RateLimitConfigs.GUILD_SOUNDBOARD_SOUND_UPDATE),
		LoginRequired,
		Validator('param', GuildIdSoundIdParam),
		Validator('json', GuildSoundboardSoundUpdateRequest),
		OpenAPI({
			operationId: 'update_guild_soundboard_sound',
			summary: 'Update guild soundboard sound',
			description:
				'Update guild soundboard sound. The uploader needs create_expressions permission; anyone else needs manage_expressions. Updates the name, volume, or emoji; the audio itself cannot be changed.',
			requestSchema: GuildSoundboardSoundUpdateRequest,
			responseSchema: SoundboardSoundResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const {guild_id, sound_id} = ctx.req.valid('param');
			const userId = ctx.get('user').id;
			const guildId = createGuildID(guild_id);
			const soundId = createSoundboardSoundID(sound_id);
			const {name, volume, emoji_id, emoji_name} = ctx.req.valid('json');
			const auditLogReason = ctx.get('auditLogReason') ?? null;
			const service: SoundboardService = ctx.get('soundboardService');
			return ctx.json(
				await service.updateSound(
					{
						userId,
						guildId,
						soundId,
						name,
						volume,
						emojiId: optionalEmojiId(emoji_id),
						emojiName: emoji_name,
					},
					auditLogReason,
				),
			);
		},
	);
	app.delete(
		'/guilds/:guild_id/soundboard-sounds/:sound_id',
		RateLimitMiddleware(RateLimitConfigs.GUILD_SOUNDBOARD_SOUND_DELETE),
		LoginRequired,
		Validator('param', GuildIdSoundIdParam),
		OpenAPI({
			operationId: 'delete_guild_soundboard_sound',
			summary: 'Delete guild soundboard sound',
			description:
				'Delete guild soundboard sound. The uploader needs create_expressions permission; anyone else needs manage_expressions. Removes the sound and its audio file.',
			responseSchema: null,
			statusCode: 204,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
		}),
		async (ctx) => {
			const {guild_id, sound_id} = ctx.req.valid('param');
			const userId = ctx.get('user').id;
			const guildId = createGuildID(guild_id);
			const soundId = createSoundboardSoundID(sound_id);
			const auditLogReason = ctx.get('auditLogReason') ?? null;
			const service: SoundboardService = ctx.get('soundboardService');
			await service.deleteSound({userId, guildId, soundId}, auditLogReason);
			return ctx.body(null, 204);
		},
	);
}
