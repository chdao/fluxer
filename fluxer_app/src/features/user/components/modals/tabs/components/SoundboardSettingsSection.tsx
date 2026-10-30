// SPDX-License-Identifier: AGPL-3.0-or-later

import {Switch} from '@app/features/ui/components/form/FormSwitch';
import {RESET_SLIDER_TO_DEFAULT_VALUE_DESCRIPTOR, Slider} from '@app/features/ui/components/Slider';
import {canResetSliderValue, SliderResetIconButton} from '@app/features/ui/components/slider/SliderResetIconButton';
import {formatRoundedPercentage} from '@app/features/ui/utils/PercentageFormatting';
import styles from '@app/features/user/components/modals/tabs/components/SoundboardSettingsSection.module.css';
import VoiceSettings, {SOUNDBOARD_VOLUME_DEFAULT} from '@app/features/voice/state/VoiceSettings';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import {useCallback} from 'react';

const PLAY_SOUNDBOARD_SOUNDS_DESCRIPTOR = msg({
	message: 'Play soundboard sounds',
	comment:
		'Switch label in Voice & Video settings. When off, the user no longer hears soundboard sounds other people play in voice channels.',
});
const PLAY_SOUNDBOARD_SOUNDS_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Hear sounds that people play from the soundboard in your voice channel.',
	comment: 'Description under the "Play soundboard sounds" switch in Voice & Video settings.',
});
const SOUNDBOARD_VOLUME_DESCRIPTOR = msg({
	message: 'Soundboard volume',
	comment: 'Slider label in Voice & Video settings adjusting how loud soundboard sounds play for the current user.',
});

export const SoundboardSettingsSection = observer(function SoundboardSettingsSection() {
	const {i18n} = useLingui();
	const enabled = VoiceSettings.getSoundboardSoundsEnabled();
	const volume = VoiceSettings.getSoundboardVolume();
	const formatPercentage = useCallback((value: number) => formatRoundedPercentage(i18n.locale, value), [i18n.locale]);
	return (
		<div className={styles.container} data-flx="user.soundboard-settings-section.container">
			<Switch
				label={i18n._(PLAY_SOUNDBOARD_SOUNDS_DESCRIPTOR)}
				description={i18n._(PLAY_SOUNDBOARD_SOUNDS_DESCRIPTION_DESCRIPTOR)}
				value={enabled}
				onChange={VoiceSettings.setSoundboardSoundsEnabled}
				data-flx="user.soundboard-settings-section.switch.set-soundboard-sounds-enabled"
			/>
			<div data-flx="user.soundboard-settings-section.volume">
				<div className={styles.sliderLabelRow} data-flx="user.soundboard-settings-section.slider-label-row">
					<div className={styles.sliderLabel} data-flx="user.soundboard-settings-section.slider-label">
						{i18n._(SOUNDBOARD_VOLUME_DESCRIPTOR)}
					</div>
					<SliderResetIconButton
						canReset={canResetSliderValue(volume, SOUNDBOARD_VOLUME_DEFAULT)}
						onReset={() => VoiceSettings.setSoundboardVolume(SOUNDBOARD_VOLUME_DEFAULT)}
						ariaLabel={i18n._(RESET_SLIDER_TO_DEFAULT_VALUE_DESCRIPTOR)}
						dataFlx="user.soundboard-settings-section.reset-button.soundboard-volume"
						data-flx="user.soundboard-settings-section.slider-reset-icon-button"
					/>
				</div>
				<Slider
					value={volume}
					defaultValue={volume}
					factoryDefaultValue={SOUNDBOARD_VOLUME_DEFAULT}
					minValue={0}
					maxValue={100}
					step={1}
					markers={[0, 25, 50, 75, 100]}
					stickToMarkers={false}
					disabled={!enabled}
					onMarkerRender={formatPercentage}
					onValueRender={formatPercentage}
					onValueChange={VoiceSettings.setSoundboardVolume}
					data-flx="user.soundboard-settings-section.slider"
				/>
			</div>
		</div>
	);
});
