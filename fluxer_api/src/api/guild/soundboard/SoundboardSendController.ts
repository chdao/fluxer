// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChannelID, createGuildID} from '@app/api/BrandedTypes';
import type {SoundboardSendService} from '@app/api/guild/soundboard/SoundboardSendService';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {ChannelIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {SendSoundboardSoundRequest} from '@fluxer/schema/src/domains/guild/GuildSoundboardSchemas';

export function SoundboardSendController(app: HonoApp) {
	app.post(
		'/channels/:channel_id/send-soundboard-sound',
		RateLimitMiddleware(RateLimitConfigs.VOICE_SOUNDBOARD_SEND),
		LoginRequired,
		Validator('param', ChannelIdParam),
		Validator('json', SendSoundboardSoundRequest),
		OpenAPI({
			operationId: 'send_soundboard_sound',
			summary: 'Send a soundboard sound to a voice channel',
			description:
				'Plays a soundboard sound in the voice channel the caller is connected to. Requires connect, speak, and use_soundboard permissions; sounds from another guild also need use_external_sounds and membership in that guild. Fans out a VOICE_CHANNEL_EFFECT_SEND gateway event to everyone in the channel, including the caller; clients play the audio locally and no LiveKit track is published.',
			requestSchema: SendSoundboardSoundRequest,
			responseSchema: null,
			statusCode: 204,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Voice'],
		}),
		async (ctx) => {
			const userId = ctx.get('user').id;
			const channelId = createChannelID(ctx.req.valid('param').channel_id);
			const {sound_id, source_guild_id} = ctx.req.valid('json');
			const service: SoundboardSendService = ctx.get('soundboardSendService');
			await service.send({
				userId,
				channelId,
				soundId: sound_id,
				sourceGuildId: source_guild_id == null ? null : createGuildID(source_guild_id),
			});
			return ctx.body(null, 204);
		},
	);
}
