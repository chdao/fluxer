// SPDX-License-Identifier: AGPL-3.0-or-later

export {
	ENTRANCE_SOUND_EXT_TO_MIME as SOUNDBOARD_SOUND_EXT_TO_MIME,
	ENTRANCE_SOUND_EXTENSIONS as SOUNDBOARD_SOUND_EXTENSIONS,
	type EntranceSoundExtension as SoundboardSoundExtension,
	entranceSoundExtensionFromFormat as soundboardSoundExtensionFromFormat,
	entranceSoundExtensionFromMime as soundboardSoundExtensionFromMime,
} from '@fluxer/constants/src/EntranceSoundConstants';

export const SOUNDBOARD_SOUND_MAX_BYTES = 20 * 1024 * 1024;
export const SOUNDBOARD_SOUND_MIN_DURATION_MS = 100;
export const SOUNDBOARD_SOUND_MAX_DURATION_MS = 30_000;
export const SOUNDBOARD_SOUND_NAME_MIN_LENGTH = 2;
export const SOUNDBOARD_SOUND_NAME_MAX_LENGTH = 32;
export const SOUNDBOARD_SOUND_DEFAULT_VOLUME = 1;
export const MAX_GUILD_SOUNDBOARD_SOUNDS = 200;

export interface SoundboardDefaultSound {
	readonly sound_id: string;
	readonly name: string;
	readonly emoji_name: string;
	readonly duration_ms: number;
	readonly file: string;
}

// Built-in sounds bundled with the app under fluxer_app/src/media/sounds/soundboard/, with
// Discord-style small integer ids. Empty: the synthesised placeholders were removed; guilds
// upload their own sounds.
export const SOUNDBOARD_DEFAULT_SOUNDS: ReadonlyArray<SoundboardDefaultSound> = Object.freeze([]);

export function findSoundboardDefaultSound(soundId: string): SoundboardDefaultSound | null {
	return SOUNDBOARD_DEFAULT_SOUNDS.find((sound) => sound.sound_id === soundId) ?? null;
}
