// SPDX-License-Identifier: AGPL-3.0-or-later

import {Endpoints} from '@app/features/app/constants/Endpoints';
import {http} from '@app/features/platform/transport/RestTransport';
import {HttpError} from '@app/features/platform/types/EndpointError';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {failureRetryAfterSeconds} from '@app/features/platform/utils/ResponseInspection';
import SoundboardPlaybackEngine from '@app/features/voice/engine/SoundboardPlaybackEngine';
import GuildSoundboard from '@app/features/voice/state/GuildSoundboard';
import type {SoundboardSound, WireSoundboardSound} from '@app/features/voice/utils/SoundboardSounds';
import {HttpStatus} from '@fluxer/constants/src/HttpConstants';

const logger = new Logger('SoundboardCommands');

const FALLBACK_RATE_LIMIT_COOLDOWN_MS = 2000;

interface SoundboardSoundCreateRequest {
	name: string;
	sound: string;
	volume: number;
	emojiId: string | null;
	emojiName: string | null;
}

interface SoundboardSoundUpdateRequest {
	name?: string;
	volume?: number;
	emojiId?: string | null;
	emojiName?: string | null;
}

export type SendSoundboardSoundResult = {ok: true} | {ok: false; retryAfterMs: number | null; error: unknown};

function toWireEmojiFields(emojiId: string | null | undefined, emojiName: string | null | undefined) {
	return {
		...(emojiId !== undefined ? {emoji_id: emojiId} : {}),
		...(emojiName !== undefined ? {emoji_name: emojiName} : {}),
	};
}

export function deriveSoundboardSoundName(fileName: string): string {
	const trimmed = fileName.trim();
	const lastDot = trimmed.lastIndexOf('.');
	const base = (lastDot > 0 ? trimmed.slice(0, lastDot) : trimmed).replace(/[_-]+/g, ' ').trim();
	return base.slice(0, 32);
}

export async function create(guildId: string, request: SoundboardSoundCreateRequest): Promise<SoundboardSound | null> {
	try {
		const response = await http.post<WireSoundboardSound>(Endpoints.GUILD_SOUNDBOARD_SOUNDS(guildId), {
			body: {
				name: request.name,
				sound: request.sound,
				volume: request.volume,
				...toWireEmojiFields(request.emojiId, request.emojiName),
			},
		});
		logger.debug(`Created soundboard sound ${request.name} in guild ${guildId}`);
		return GuildSoundboard.upsertSound(response.body);
	} catch (error) {
		logger.error(`Failed to create soundboard sound ${request.name} in guild ${guildId}:`, error);
		throw error;
	}
}

export async function update(
	guildId: string,
	soundId: string,
	request: SoundboardSoundUpdateRequest,
): Promise<SoundboardSound | null> {
	try {
		const response = await http.patch<WireSoundboardSound>(Endpoints.GUILD_SOUNDBOARD_SOUND(guildId, soundId), {
			body: {
				...(request.name !== undefined ? {name: request.name} : {}),
				...(request.volume !== undefined ? {volume: request.volume} : {}),
				...toWireEmojiFields(request.emojiId, request.emojiName),
			},
		});
		logger.debug(`Updated soundboard sound ${soundId} in guild ${guildId}`);
		return GuildSoundboard.upsertSound(response.body);
	} catch (error) {
		logger.error(`Failed to update soundboard sound ${soundId} in guild ${guildId}:`, error);
		throw error;
	}
}

export async function remove(guildId: string, soundId: string): Promise<void> {
	try {
		await http.delete(Endpoints.GUILD_SOUNDBOARD_SOUND(guildId, soundId));
		GuildSoundboard.removeSound(guildId, soundId);
		logger.debug(`Removed soundboard sound ${soundId} from guild ${guildId}`);
	} catch (error) {
		logger.error(`Failed to remove soundboard sound ${soundId} from guild ${guildId}:`, error);
		throw error;
	}
}

function readRetryAfterMs(error: unknown): number | null {
	const retryAfterSeconds = failureRetryAfterSeconds(error);
	if (retryAfterSeconds != null && retryAfterSeconds > 0) {
		return Math.ceil(retryAfterSeconds * 1000);
	}
	if (error instanceof HttpError) {
		const header = Number.parseFloat(error.responseHeaders['retry-after'] ?? '');
		if (Number.isFinite(header) && header > 0) return Math.ceil(header * 1000);
	}
	return null;
}

export async function send(channelId: string, sound: SoundboardSound): Promise<SendSoundboardSoundResult> {
	try {
		await http.post(Endpoints.CHANNEL_SEND_SOUNDBOARD_SOUND(channelId), {
			body: {
				sound_id: sound.soundId,
				...(sound.guildId != null ? {source_guild_id: sound.guildId} : {}),
			},
		});
		return {ok: true};
	} catch (error) {
		if (error instanceof HttpError && error.status === HttpStatus.TOO_MANY_REQUESTS) {
			const retryAfterMs = readRetryAfterMs(error) ?? FALLBACK_RATE_LIMIT_COOLDOWN_MS;
			GuildSoundboard.setSendCooldown(retryAfterMs);
			return {ok: false, retryAfterMs, error};
		}
		logger.warn('Failed to send soundboard sound', {channelId, soundId: sound.soundId, error});
		return {ok: false, retryAfterMs: null, error};
	}
}

export function preview(sound: SoundboardSound): Promise<boolean> {
	return SoundboardPlaybackEngine.preview(sound);
}
