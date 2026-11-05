// SPDX-License-Identifier: AGPL-3.0-or-later

import {getCachedNumberFormat} from '@app/features/i18n/utils/IntlCache';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import styles from '@app/features/user/components/modals/tabs/AccessibilityTab.module.css';
import {CompactComboboxRow} from '@app/features/user/components/modals/tabs/components/CompactComboboxRow';
import UserSettings from '@app/features/user/state/UserSettings';
import NaturalTtsPrefs from '@app/features/voice/state/NaturalTtsPrefs';
import {
	getKokoroVoiceLanguageTag,
	getKokoroVoicesForLocale,
	resolveKokoroVoice,
} from '@app/features/voice/utils/kokoro_tts/KokoroTtsCatalog';
import KokoroTtsEngine from '@app/features/voice/utils/kokoro_tts/KokoroTtsEngine';
import TtsUtils from '@app/features/voice/utils/VoiceTtsUtils';
import type {NaturalTtsVoice} from '@fluxer/desktop_ipc/src/NaturalTtsContract';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import {useCallback, useMemo} from 'react';

const NATURAL_VOICE_DESCRIPTOR = msg({
	message: 'Natural voice',
	comment: 'Accessibility setting toggle for a lifelike text-to-speech voice. Keep it concise.',
});
const NATURAL_VOICE_DESCRIPTION_DESCRIPTOR = msg({
	message:
		'Read messages aloud with a lifelike voice that runs on this device. The voice model ({size}) downloads the first time it is needed.',
	comment:
		'Description of the natural text-to-speech voice setting in the accessibility tab. Preserve {size}; it is a download size such as "325 MB".',
});
const NARRATOR_VOICE_DESCRIPTOR = msg({
	message: 'Narrator voice',
	comment: 'Label for choosing which text-to-speech voice reads messages aloud. Keep it concise.',
});
const DOWNLOADING_VOICE_MODEL_DESCRIPTOR = msg({
	message: 'Downloading the voice model… {percent}%',
	comment:
		'Status shown while the natural text-to-speech voice downloads. Preserve {percent}; it is a whole number from 0 to 100.',
});
const VOICE_MODEL_DOWNLOAD_FAILED_DESCRIPTOR = msg({
	message: "The voice model couldn't be downloaded, so your system voice is used for now.",
	comment: 'Status shown when the natural text-to-speech voice failed to download.',
});
const NATURAL_VOICE_UNAVAILABLE_FOR_LANGUAGE_DESCRIPTOR = msg({
	message: "Natural voices aren't available in your language yet, so your system voice is used.",
	comment: 'Status shown when no natural text-to-speech voice exists for the app language.',
});

function describeVoice(voice: NaturalTtsVoice, languageNames: Intl.DisplayNames | null): string {
	const language = languageNames?.of(getKokoroVoiceLanguageTag(voice));
	return language ? `${voice.name} · ${language}` : voice.name;
}

export const NaturalVoiceSettings = observer(() => {
	const {i18n} = useLingui();
	const locale = UserSettings.locale;
	const enabled = NaturalTtsPrefs.enabled;
	const voices = useMemo(() => getKokoroVoicesForLocale(locale), [locale]);
	const activeVoice = resolveKokoroVoice(locale, NaturalTtsPrefs.voiceId);
	const languageNames = useMemo(() => {
		try {
			return new Intl.DisplayNames([i18n.locale], {type: 'language'});
		} catch {
			return null;
		}
	}, [i18n.locale]);
	const voiceOptions = useMemo(
		() => voices.map((voice) => ({value: voice.id, label: describeVoice(voice, languageNames)})),
		[voices, languageNames],
	);
	const supported = KokoroTtsEngine.isSupported();
	const modelSize = getCachedNumberFormat(i18n.locale, {
		style: 'unit',
		unit: 'megabyte',
		unitDisplay: 'short',
		maximumFractionDigits: 0,
	}).format(KokoroTtsEngine.getModelSize() / 1_000_000);
	const handleEnabledChange = useCallback((value: boolean) => {
		TtsUtils.stop();
		NaturalTtsPrefs.setEnabled(value);
	}, []);
	const handleVoiceChange = useCallback((voiceId: string) => {
		TtsUtils.stop();
		NaturalTtsPrefs.setVoiceId(voiceId);
	}, []);
	if (!supported) return null;
	let status: string | null = null;
	if (enabled && activeVoice === null) {
		status = i18n._(NATURAL_VOICE_UNAVAILABLE_FOR_LANGUAGE_DESCRIPTOR);
	} else if (enabled && KokoroTtsEngine.status === 'loading') {
		status = i18n._(DOWNLOADING_VOICE_MODEL_DESCRIPTOR, {
			percent: Math.floor(KokoroTtsEngine.downloadProgress * 100),
		});
	} else if (enabled && KokoroTtsEngine.status === 'failed') {
		status = i18n._(VOICE_MODEL_DOWNLOAD_FAILED_DESCRIPTOR);
	}
	return (
		<>
			<Switch
				label={i18n._(NATURAL_VOICE_DESCRIPTOR)}
				description={i18n._(NATURAL_VOICE_DESCRIPTION_DESCRIPTOR, {size: modelSize})}
				value={enabled}
				onChange={handleEnabledChange}
				data-flx="user.accessibility-tab.natural-voice-settings.switch.enabled"
			/>
			{enabled && activeVoice && (
				<CompactComboboxRow<string>
					label={i18n._(NARRATOR_VOICE_DESCRIPTOR)}
					value={activeVoice.id}
					options={voiceOptions}
					onChange={handleVoiceChange}
					controlWidth="medium"
					dataFlx="user.accessibility-tab.natural-voice-settings.select.voice"
					data-flx="user.accessibility-tab.natural-voice-settings.compact-combobox-row.voice"
				/>
			)}
			{status && (
				<p className={styles.ttsPreviewDescription} data-flx="user.accessibility-tab.natural-voice-settings.status">
					{status}
				</p>
			)}
		</>
	);
});
