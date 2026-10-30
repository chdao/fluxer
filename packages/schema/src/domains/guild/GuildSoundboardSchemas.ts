// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	SOUNDBOARD_SOUND_MAX_BYTES,
	SOUNDBOARD_SOUND_NAME_MAX_LENGTH,
	SOUNDBOARD_SOUND_NAME_MIN_LENGTH,
} from '@fluxer/constants/src/SoundboardConstants';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {UnicodeRoleEmojiType} from '@fluxer/schema/src/primitives/EmojiValidators';
import {createBase64StringType} from '@fluxer/schema/src/primitives/FileValidators';
import {createStringType, SnowflakeStringType, SnowflakeType} from '@fluxer/schema/src/primitives/SchemaPrimitives';
import {z} from 'zod';

const SOUNDBOARD_SOUND_BASE64_MAX_CHARS = Math.ceil((SOUNDBOARD_SOUND_MAX_BYTES * 4) / 3) + 32;

const SoundboardSoundVolumeType = z.number().min(0).max(1);

export const SoundboardSoundResponse = z.object({
	sound_id: SnowflakeStringType.describe('The ID of the sound; built-in default sounds use small integer IDs'),
	guild_id: SnowflakeStringType.nullable().describe('The guild the sound belongs to, or null for a default sound'),
	name: z.string().describe('The name of the sound'),
	volume: SoundboardSoundVolumeType.describe('Playback volume of the sound, from 0 to 1'),
	emoji_id: SnowflakeStringType.nullable().describe('The ID of the custom emoji shown with the sound'),
	emoji_name: z.string().nullable().describe('The Unicode emoji shown with the sound'),
	user_id: SnowflakeStringType.nullable().describe('The user who uploaded the sound, or null for a default sound'),
	available: z.boolean().describe('Whether the sound can currently be played'),
	duration_ms: z.number().int().min(0).describe('Length of the sound in milliseconds'),
	content_type: z.string().nullable().describe('MIME type of the audio file, or null for a default sound'),
	url: z.url().nullable().describe('CDN URL of the audio file, or null for a default sound bundled with the client'),
});

export type SoundboardSoundResponse = z.infer<typeof SoundboardSoundResponse>;

export const SoundboardSoundListResponse = z.object({
	items: z.array(SoundboardSoundResponse).describe('The soundboard sounds of the guild'),
});

export type SoundboardSoundListResponse = z.infer<typeof SoundboardSoundListResponse>;

export const SoundboardDefaultSoundListResponse = z.array(SoundboardSoundResponse);

export type SoundboardDefaultSoundListResponse = z.infer<typeof SoundboardDefaultSoundListResponse>;

export const GuildSoundboardSoundCreateRequest = z.object({
	name: createStringType(SOUNDBOARD_SOUND_NAME_MIN_LENGTH, SOUNDBOARD_SOUND_NAME_MAX_LENGTH).describe(
		`The name of the sound (${SOUNDBOARD_SOUND_NAME_MIN_LENGTH}-${SOUNDBOARD_SOUND_NAME_MAX_LENGTH} characters)`,
	),
	sound: createBase64StringType(1, SOUNDBOARD_SOUND_BASE64_MAX_CHARS).describe(
		'Base64-encoded MP3, OGG, M4A, or WAV audio, optionally as a data URI',
	),
	volume: SoundboardSoundVolumeType.nullish().describe('Playback volume of the sound, from 0 to 1 (defaults to 1)'),
	emoji_id: SnowflakeType.nullish().describe('The ID of a custom emoji to show with the sound'),
	emoji_name: UnicodeRoleEmojiType.nullish().describe('A Unicode emoji to show with the sound'),
});

export type GuildSoundboardSoundCreateRequest = z.infer<typeof GuildSoundboardSoundCreateRequest>;

export const GuildSoundboardSoundUpdateRequest = z.object({
	name: createStringType(SOUNDBOARD_SOUND_NAME_MIN_LENGTH, SOUNDBOARD_SOUND_NAME_MAX_LENGTH)
		.optional()
		.describe(
			`The name of the sound (${SOUNDBOARD_SOUND_NAME_MIN_LENGTH}-${SOUNDBOARD_SOUND_NAME_MAX_LENGTH} characters)`,
		),
	volume: SoundboardSoundVolumeType.nullish().describe('Playback volume of the sound, from 0 to 1'),
	emoji_id: SnowflakeType.nullish().describe('The ID of a custom emoji to show with the sound, or null to clear it'),
	emoji_name: UnicodeRoleEmojiType.nullish().describe('A Unicode emoji to show with the sound, or null to clear it'),
});

export type GuildSoundboardSoundUpdateRequest = z.infer<typeof GuildSoundboardSoundUpdateRequest>;

export const SendSoundboardSoundRequest = z.object({
	sound_id: SnowflakeType.describe('The ID of the sound to play'),
	source_guild_id: SnowflakeType.nullish().describe(
		'The guild the sound belongs to; omit for default sounds and sounds of the channel guild',
	),
});

export type SendSoundboardSoundRequest = z.infer<typeof SendSoundboardSoundRequest>;

export const GuildIdSoundIdParam = GuildIdParam.extend({
	sound_id: SnowflakeType.describe('The ID of the soundboard sound'),
});

export type GuildIdSoundIdParam = z.infer<typeof GuildIdSoundIdParam>;
