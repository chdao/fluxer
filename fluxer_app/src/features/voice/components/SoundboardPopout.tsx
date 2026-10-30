// SPDX-License-Identifier: AGPL-3.0-or-later

import styles from '@app/features/voice/components/SoundboardPopout.module.css';
import {SoundboardPicker} from '@app/features/voice/components/soundboard/SoundboardPicker';
import {observer} from 'mobx-react-lite';

interface SoundboardPopoutProps {
	channelId: string;
	guildId: string;
	onClose: () => void;
}

export const SoundboardPopout = observer(function SoundboardPopout({
	channelId,
	guildId,
	onClose,
}: SoundboardPopoutProps) {
	return (
		<div className={styles.container} data-flx="voice.soundboard-popout.container">
			<SoundboardPicker
				channelId={channelId}
				guildId={guildId}
				onClose={onClose}
				autoFocusSearch={true}
				className={styles.picker}
				data-flx="voice.soundboard-popout.soundboard-picker"
			/>
		</div>
	);
});
