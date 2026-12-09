// SPDX-License-Identifier: AGPL-3.0-or-later

import {useShouldAnimate} from '@app/features/app/hooks/useShouldAnimate';
import styles from '@app/features/channel/components/channel_name/ChannelNameText.module.css';
import {buildCustomEmojiURL} from '@app/features/expressions/utils/CustomEmojiImageUrl';
import {type ChannelNamePiece, parseChannelNameEmoji} from '@fluxer/schema/src/primitives/ChannelNameEmoji';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useMemo, useState} from 'react';

type EmojiPiece = Extract<ChannelNamePiece, {kind: 'emoji'}>;

const ChannelNameEmoji = observer(function ChannelNameEmoji({
	piece,
	isHovering,
	className,
}: {
	piece: EmojiPiece;
	isHovering: boolean;
	className?: string;
}) {
	const shouldAnimate = useShouldAnimate({kind: 'emoji', isAnimated: piece.animated, isHovering});
	const animated = piece.animated && shouldAnimate;
	const url = useMemo(() => buildCustomEmojiURL({id: piece.id, animated}), [piece.id, animated]);
	const [failedUrl, setFailedUrl] = useState<string | null>(null);
	const label = `:${piece.name}:`;
	if (!url || failedUrl === url) {
		return (
			<span className={styles.fallback} data-flx="channel.channel-name-text.fallback">
				{label}
			</span>
		);
	}
	return (
		<img
			src={url}
			alt={label}
			title={label}
			draggable={false}
			loading="lazy"
			className={clsx('emoji', styles.emoji, className)}
			data-emoji-id={piece.id}
			data-animated={piece.animated}
			onError={() => setFailedUrl(url)}
			data-flx="channel.channel-name-text.emoji"
		/>
	);
});

/**
 * A channel name with its custom emoji tokens (`<:name:id>`, `<a:name:id>`) drawn as images.
 * Animated emoji follow the message rule: they animate when "animate emoji" is on (and reduced
 * motion allows), otherwise while the name is hovered. Pass `isHovering` when a parent row owns
 * the hover; otherwise the name tracks hover over itself.
 */
export const ChannelNameText = observer(function ChannelNameText({
	name,
	isHovering,
	emojiClassName,
}: {
	name: string | null | undefined;
	isHovering?: boolean;
	emojiClassName?: string;
}): React.ReactElement {
	const text = name ?? '';
	const pieces = useMemo(() => parseChannelNameEmoji(text), [text]);
	const [selfHover, setSelfHover] = useState(false);
	if (!pieces.some((piece) => piece.kind === 'emoji')) {
		return <>{text}</>;
	}
	const hovering = isHovering ?? selfHover;
	const content = pieces.map((piece, index) =>
		piece.kind === 'text' ? (
			<span key={index} data-flx="channel.channel-name-text.text">
				{piece.text}
			</span>
		) : (
			<ChannelNameEmoji
				key={index}
				piece={piece}
				isHovering={hovering}
				className={emojiClassName}
				data-flx="channel.channel-name-text.channel-name-emoji"
			/>
		),
	);
	if (isHovering !== undefined) {
		return <>{content}</>;
	}
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: hover only starts animated emoji, as in messages; no action.
		<span
			onMouseEnter={() => setSelfHover(true)}
			onMouseLeave={() => setSelfHover(false)}
			data-flx="channel.channel-name-text.hover"
		>
			{content}
		</span>
	);
});
