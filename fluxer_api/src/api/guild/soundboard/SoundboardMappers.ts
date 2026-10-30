// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import type {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {
	SOUNDBOARD_SOUND_DEFAULT_VOLUME,
	SOUNDBOARD_SOUND_EXT_TO_MIME,
	type SoundboardDefaultSound,
	soundboardSoundExtensionFromFormat,
} from '@fluxer/constants/src/SoundboardConstants';
import type {SoundboardSoundResponse} from '@fluxer/schema/src/domains/guild/GuildSoundboardSchemas';

export const SOUNDBOARD_SOUND_PATH_PREFIX = 'soundboard-sounds';

export function soundboardSoundS3Key(guildId: GuildID, hash: string, extension: string): string {
	return `${SOUNDBOARD_SOUND_PATH_PREFIX}/${guildId}/${hash}.${extension}`;
}

export function soundboardSoundCdnUrl(sound: GuildSoundboardSound): string {
	return `${Config.endpoints.media}/${soundboardSoundS3Key(sound.guildId, sound.hash, sound.extension)}`;
}

export function mapGuildSoundboardSoundToResponse(sound: GuildSoundboardSound): SoundboardSoundResponse {
	return {
		sound_id: sound.id.toString(),
		guild_id: sound.guildId.toString(),
		name: sound.name,
		volume: sound.volume,
		emoji_id: sound.emojiId?.toString() ?? null,
		emoji_name: sound.emojiName,
		user_id: sound.userId.toString(),
		available: sound.available,
		duration_ms: sound.durationMs,
		content_type: sound.contentType,
		url: soundboardSoundCdnUrl(sound),
	};
}

export function mapDefaultSoundboardSoundToResponse(sound: SoundboardDefaultSound): SoundboardSoundResponse {
	const extension = soundboardSoundExtensionFromFormat(sound.file.split('.').pop());
	return {
		sound_id: sound.sound_id,
		guild_id: null,
		name: sound.name,
		volume: SOUNDBOARD_SOUND_DEFAULT_VOLUME,
		emoji_id: null,
		emoji_name: sound.emoji_name,
		user_id: null,
		available: true,
		duration_ms: sound.duration_ms,
		content_type: extension ? SOUNDBOARD_SOUND_EXT_TO_MIME[extension] : null,
		url: null,
	};
}
