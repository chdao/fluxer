// SPDX-License-Identifier: AGPL-3.0-or-later

import * as EmojiUtils from '@app/features/expressions/utils/EmojiUtils';
import UnicodeEmojis from '@app/features/expressions/utils/UnicodeEmojis';
import * as AvatarUtils from '@app/features/user/utils/AvatarUtils';
import airhornSound from '@app/media/sounds/soundboard/airhorn.mp3';
import baDumTssSound from '@app/media/sounds/soundboard/ba-dum-tss.mp3';
import boingSound from '@app/media/sounds/soundboard/boing.mp3';
import cricketSound from '@app/media/sounds/soundboard/cricket.mp3';
import dingSound from '@app/media/sounds/soundboard/ding.mp3';
import golfClapSound from '@app/media/sounds/soundboard/golf-clap.mp3';
import quackSound from '@app/media/sounds/soundboard/quack.mp3';
import sadHornSound from '@app/media/sounds/soundboard/sad-horn.mp3';
import {
	findSoundboardDefaultSound,
	SOUNDBOARD_DEFAULT_SOUNDS,
	SOUNDBOARD_SOUND_DEFAULT_VOLUME,
	type SoundboardDefaultSound,
} from '@fluxer/constants/src/SoundboardConstants';

export interface WireSoundboardSound {
	sound_id: string;
	guild_id: string | null;
	name: string;
	volume: number;
	emoji_id: string | null;
	emoji_name: string | null;
	user_id: string | null;
	available: boolean;
	duration_ms: number;
	content_type: string | null;
	url: string | null;
}

export interface SoundboardSound {
	soundId: string;
	guildId: string | null;
	name: string;
	volume: number;
	emojiId: string | null;
	emojiName: string | null;
	userId: string | null;
	available: boolean;
	durationMs: number;
	contentType: string | null;
	url: string | null;
}

const BUNDLED_DEFAULT_SOUND_URLS: Readonly<Record<string, string>> = {
	'quack.mp3': quackSound,
	'airhorn.mp3': airhornSound,
	'cricket.mp3': cricketSound,
	'golf-clap.mp3': golfClapSound,
	'sad-horn.mp3': sadHornSound,
	'ba-dum-tss.mp3': baDumTssSound,
	'ding.mp3': dingSound,
	'boing.mp3': boingSound,
};

function clampSoundVolume(volume: unknown): number {
	if (typeof volume !== 'number' || !Number.isFinite(volume)) return SOUNDBOARD_SOUND_DEFAULT_VOLUME;
	return Math.max(0, Math.min(1, volume));
}

export function soundboardSoundFromWire(wire: WireSoundboardSound): SoundboardSound {
	return {
		soundId: wire.sound_id,
		guildId: wire.guild_id ?? null,
		name: wire.name,
		volume: clampSoundVolume(wire.volume),
		emojiId: wire.emoji_id ?? null,
		emojiName: wire.emoji_name ?? null,
		userId: wire.user_id ?? null,
		available: wire.available !== false,
		durationMs: wire.duration_ms,
		contentType: wire.content_type ?? null,
		url: wire.url ?? null,
	};
}

function defaultSoundToRecord(sound: SoundboardDefaultSound): SoundboardSound {
	return {
		soundId: sound.sound_id,
		guildId: null,
		name: sound.name,
		volume: SOUNDBOARD_SOUND_DEFAULT_VOLUME,
		emojiId: null,
		emojiName: sound.emoji_name,
		userId: null,
		available: true,
		durationMs: sound.duration_ms,
		contentType: 'audio/mpeg',
		url: null,
	};
}

export function buildBundledDefaultSoundboardSounds(): ReadonlyArray<SoundboardSound> {
	return SOUNDBOARD_DEFAULT_SOUNDS.map(defaultSoundToRecord);
}

// Default sounds ship with the app, so their wire url is null and the bundled asset is played instead.
export function resolveSoundboardSoundURL(sound: Pick<SoundboardSound, 'soundId' | 'guildId' | 'url'>): string | null {
	if (sound.url) return sound.url;
	if (sound.guildId != null) return null;
	const defaultSound = findSoundboardDefaultSound(sound.soundId);
	return defaultSound ? (BUNDLED_DEFAULT_SOUND_URLS[defaultSound.file] ?? null) : null;
}

export function getSoundboardSoundCacheKey(sound: Pick<SoundboardSound, 'soundId' | 'guildId' | 'url'>): string {
	if (sound.guildId == null) return `soundboard:default:${sound.soundId}`;
	return `soundboard:${sound.guildId}:${sound.soundId}:${sound.url ?? ''}`;
}

export function getSoundboardEmojiURL(emoji: {emojiId: string | null; emojiName: string | null}): string | null {
	if (emoji.emojiId) {
		return AvatarUtils.getEmojiURL({id: emoji.emojiId, animated: false}) || null;
	}
	if (emoji.emojiName) {
		return EmojiUtils.getEmojiURL(UnicodeEmojis.normalizeEmojiNameToSurrogate(emoji.emojiName));
	}
	return null;
}
