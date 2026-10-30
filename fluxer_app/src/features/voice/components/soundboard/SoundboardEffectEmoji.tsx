// SPDX-License-Identifier: AGPL-3.0-or-later

import styles from '@app/features/voice/components/soundboard/SoundboardEffectEmoji.module.css';
import {SoundboardEmoji} from '@app/features/voice/components/soundboard/SoundboardEmoji';
import SoundboardEffects from '@app/features/voice/state/SoundboardEffects';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';

interface SoundboardEffectEmojiProps {
	userId: string | null | undefined;
	channelId?: string | null;
	variant: 'tile' | 'inline';
	className?: string;
}

const EMOJI_SIZE: Record<SoundboardEffectEmojiProps['variant'], number> = {tile: 48, inline: 16};

// Briefly shows the emoji of a soundboard sound someone just played, over their tile or next to their name.
export const SoundboardEffectEmoji = observer(function SoundboardEffectEmoji({
	userId,
	channelId,
	variant,
	className,
}: SoundboardEffectEmojiProps) {
	const effect = SoundboardEffects.getActiveEffect(userId, channelId);
	if (!effect) return null;
	return (
		<span
			key={effect.key}
			className={clsx(styles.effect, variant === 'tile' ? styles.tile : styles.inline, className)}
			title={effect.soundName ?? undefined}
			aria-hidden="true"
			data-flx="voice.soundboard.soundboard-effect-emoji.effect"
		>
			<SoundboardEmoji
				emojiId={effect.emojiId}
				emojiName={effect.emojiName}
				size={EMOJI_SIZE[variant]}
				data-flx="voice.soundboard.soundboard-effect-emoji.soundboard-emoji"
			/>
		</span>
	);
});
