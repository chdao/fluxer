// SPDX-License-Identifier: AGPL-3.0-or-later

export {
	ENTRANCE_SOUND_EXT_TO_MIME as SOUNDBOARD_SOUND_EXT_TO_MIME,
	ENTRANCE_SOUND_EXTENSIONS as SOUNDBOARD_SOUND_EXTENSIONS,
	type EntranceSoundExtension as SoundboardSoundExtension,
	entranceSoundExtensionFromFormat as soundboardSoundExtensionFromFormat,
	entranceSoundExtensionFromMime as soundboardSoundExtensionFromMime,
} from '@fluxer/constants/src/EntranceSoundConstants';

export const SOUNDBOARD_SOUND_MAX_BYTES = 1024 * 1024;
export const SOUNDBOARD_SOUND_MIN_DURATION_MS = 100;
export const SOUNDBOARD_SOUND_MAX_DURATION_MS = 5200;
export const SOUNDBOARD_SOUND_NAME_MIN_LENGTH = 2;
export const SOUNDBOARD_SOUND_NAME_MAX_LENGTH = 32;
export const SOUNDBOARD_SOUND_DEFAULT_VOLUME = 1;
export const MAX_GUILD_SOUNDBOARD_SOUNDS = 48;

export interface SoundboardDefaultSound {
	readonly sound_id: string;
	readonly name: string;
	readonly emoji_name: string;
	readonly duration_ms: number;
	readonly file: string;
}

// Bundled with the app under fluxer_app/src/media/sounds/soundboard/; ids mirror Discord's small integer ids.
export const SOUNDBOARD_DEFAULT_SOUNDS: ReadonlyArray<SoundboardDefaultSound> = Object.freeze([
	{sound_id: '1', name: 'quack', emoji_name: '🦆', duration_ms: 800, file: 'quack.mp3'},
	{sound_id: '2', name: 'airhorn', emoji_name: '📯', duration_ms: 1750, file: 'airhorn.mp3'},
	{sound_id: '3', name: 'cricket', emoji_name: '🦗', duration_ms: 2100, file: 'cricket.mp3'},
	{sound_id: '4', name: 'golf clap', emoji_name: '👏', duration_ms: 2441, file: 'golf-clap.mp3'},
	{sound_id: '5', name: 'sad horn', emoji_name: '🎺', duration_ms: 2850, file: 'sad-horn.mp3'},
	{sound_id: '6', name: 'ba dum tss', emoji_name: '🥁', duration_ms: 1800, file: 'ba-dum-tss.mp3'},
	{sound_id: '7', name: 'ding', emoji_name: '🔔', duration_ms: 1600, file: 'ding.mp3'},
	{sound_id: '8', name: 'boing', emoji_name: '🌀', duration_ms: 1050, file: 'boing.mp3'},
]);

export function findSoundboardDefaultSound(soundId: string): SoundboardDefaultSound | null {
	return SOUNDBOARD_DEFAULT_SOUNDS.find((sound) => sound.sound_id === soundId) ?? null;
}
