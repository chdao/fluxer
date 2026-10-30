// SPDX-License-Identifier: AGPL-3.0-or-later

import {BottomSheet} from '@app/features/ui/bottom_sheet/BottomSheet';
import styles from '@app/features/voice/components/bottomsheets/SoundboardBottomSheet.module.css';
import {SoundboardPicker} from '@app/features/voice/components/soundboard/SoundboardPicker';
import {VOICE_SOUNDBOARD_DESCRIPTOR} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';

interface SoundboardBottomSheetProps {
	isOpen: boolean;
	onClose: () => void;
	channelId: string;
	guildId: string;
}

export const SoundboardBottomSheet = observer(function SoundboardBottomSheet({
	isOpen,
	onClose,
	channelId,
	guildId,
}: SoundboardBottomSheetProps) {
	const {i18n} = useLingui();
	return (
		<BottomSheet
			isOpen={isOpen}
			onClose={onClose}
			title={i18n._(VOICE_SOUNDBOARD_DESCRIPTOR)}
			snapPoints={[0, 0.6, 1]}
			initialSnap={1}
			disablePadding={true}
			data-flx="voice.soundboard-bottom-sheet.bottom-sheet"
		>
			<SoundboardPicker
				channelId={channelId}
				guildId={guildId}
				onClose={onClose}
				className={styles.picker}
				data-flx="voice.soundboard-bottom-sheet.soundboard-picker"
			/>
		</BottomSheet>
	);
});
