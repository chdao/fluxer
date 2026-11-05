// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	NATURAL_TTS_VOICES,
	type NaturalTtsLanguage,
	type NaturalTtsVoice,
} from '@fluxer/desktop_ipc/src/NaturalTtsContract';

// The bundled eSpeak NG phonemizer only ships English, so the natural voice is English-only for now.
export const KOKORO_ESPEAK_LANGUAGE: Readonly<Record<NaturalTtsLanguage, string>> = Object.freeze({
	'en-us': 'en-us',
	'en-gb': 'en',
});

const KOKORO_LANGUAGE_TAG: Readonly<Record<NaturalTtsLanguage, string>> = Object.freeze({
	'en-us': 'en-US',
	'en-gb': 'en-GB',
});

export function resolveKokoroLanguage(locale: string | null | undefined): NaturalTtsLanguage | null {
	const normalized = (locale ?? '').replace(/_/g, '-').toLowerCase();
	if (normalized === 'en-gb') return 'en-gb';
	if (normalized === 'en' || normalized.startsWith('en-')) return 'en-us';
	return null;
}

export function getKokoroVoicesForLocale(locale: string | null | undefined): ReadonlyArray<NaturalTtsVoice> {
	return resolveKokoroLanguage(locale) === null ? [] : NATURAL_TTS_VOICES;
}

// Any English voice may read any English locale; an unknown preference falls back to the locale's accent.
export function resolveKokoroVoice(
	locale: string | null | undefined,
	preferredVoiceId: string,
): NaturalTtsVoice | null {
	const language = resolveKokoroLanguage(locale);
	if (language === null) return null;
	const preferred = NATURAL_TTS_VOICES.find((voice) => voice.id === preferredVoiceId);
	if (preferred) return preferred;
	return NATURAL_TTS_VOICES.find((voice) => voice.language === language) ?? null;
}

export function getKokoroVoiceLanguageTag(voice: NaturalTtsVoice): string {
	return KOKORO_LANGUAGE_TAG[voice.language];
}
