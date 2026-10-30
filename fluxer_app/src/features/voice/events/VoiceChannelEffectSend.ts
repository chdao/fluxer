// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GatewayHandlerContext} from '@app/features/gateway/events/EventRouter';
import {Logger} from '@app/features/platform/utils/AppLogger';
import MediaEngine from '@app/features/voice/engine/MediaEngineFacade';
import SoundboardPlaybackEngine from '@app/features/voice/engine/SoundboardPlaybackEngine';
import GuildSoundboard from '@app/features/voice/state/GuildSoundboard';
import SoundboardEffects from '@app/features/voice/state/SoundboardEffects';

const logger = new Logger('VoiceChannelEffectSend');

interface VoiceChannelEffectSendPayload {
	channel_id: string;
	guild_id?: string | null;
	user_id: string;
	sound_id: string;
	source_guild_id?: string | null;
	sound_volume?: number | null;
	emoji_id?: string | null;
	emoji_name?: string | null;
	url?: string | null;
	duration_ms?: number | null;
	content_type?: string | null;
}

export function handleVoiceChannelEffectSend(
	data: VoiceChannelEffectSendPayload,
	_context: GatewayHandlerContext,
): void {
	if (!MediaEngine.connected || MediaEngine.channelId !== data.channel_id) {
		logger.debug('Ignoring voice channel effect for a channel we are not in', {
			eventChannelId: data.channel_id,
			localChannelId: MediaEngine.channelId,
		});
		return;
	}
	const sourceGuildId = data.source_guild_id ?? null;
	const durationMs = data.duration_ms ?? 0;
	const knownSound = GuildSoundboard.getSound(sourceGuildId, data.sound_id);
	SoundboardEffects.show({
		userId: data.user_id,
		channelId: data.channel_id,
		soundName: knownSound?.name ?? null,
		emojiId: data.emoji_id ?? null,
		emojiName: data.emoji_name ?? null,
		durationMs,
	});
	void SoundboardPlaybackEngine.play({
		senderUserId: data.user_id,
		sound: {
			soundId: data.sound_id,
			guildId: sourceGuildId,
			url: data.url ?? null,
			volume: typeof data.sound_volume === 'number' ? Math.max(0, Math.min(1, data.sound_volume)) : 1,
			durationMs,
		},
	}).catch((error) => {
		logger.warn('Failed to play soundboard sound', {soundId: data.sound_id, error});
	});
}
