// SPDX-License-Identifier: AGPL-3.0-or-later

import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import styles from '@app/features/voice/components/soundboard/SoundboardEmoji.module.css';
import {getSoundboardEmojiURL} from '@app/features/voice/utils/SoundboardSounds';
import {SpeakerHighIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import {useState} from 'react';

interface SoundboardEmojiProps {
	emojiId: string | null;
	emojiName: string | null;
	size: number;
	className?: string;
	fallbackIcon?: boolean;
}

export const SoundboardEmoji = observer(function SoundboardEmoji({
	emojiId,
	emojiName,
	size,
	className,
	fallbackIcon = true,
}: SoundboardEmojiProps) {
	const src = getSoundboardEmojiURL({emojiId, emojiName});
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const style = {width: remFromPx(size), height: remFromPx(size)};
	if (!src || failedSrc === src) {
		if (!fallbackIcon) return null;
		return (
			<span
				className={clsx(styles.emoji, className)}
				style={style}
				aria-hidden="true"
				data-flx="voice.soundboard.soundboard-emoji.fallback"
			>
				<SpeakerHighIcon
					weight="fill"
					className={styles.fallbackIcon}
					data-flx="voice.soundboard.soundboard-emoji.speaker-high-icon"
				/>
			</span>
		);
	}
	return (
		<span
			className={clsx(styles.emoji, className)}
			style={style}
			aria-hidden="true"
			data-flx="voice.soundboard.soundboard-emoji.emoji"
		>
			<img
				src={src}
				alt=""
				draggable={false}
				loading="lazy"
				className={styles.image}
				onError={() => setFailedSrc(src)}
				data-flx="voice.soundboard.soundboard-emoji.image"
			/>
		</span>
	);
});
