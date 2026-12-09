// SPDX-License-Identifier: AGPL-3.0-or-later

import styles from '@app/features/channel/components/channel_name/ChannelNameField.module.css';
import {ChannelNameText} from '@app/features/channel/components/channel_name/ChannelNameText';
import Channels from '@app/features/channel/state/Channels';
import {EmojiPickerPopout} from '@app/features/emoji/components/popouts/EmojiPickerPopout';
import Emoji from '@app/features/emoji/state/Emoji';
import type {FlatEmoji} from '@app/features/emoji/types/EmojiTypes';
import {getSkinTonedSurrogate} from '@app/features/expressions/utils/SkinToneUtils';
import {PICK_EMOJI_DESCRIPTOR} from '@app/features/forum/utils/ForumMessageDescriptors';
import {Input} from '@app/features/ui/components/form/FormInput';
import FocusRing from '@app/features/ui/focus_ring/FocusRing';
import {Popout} from '@app/features/ui/popover/PopoverPopout';
import {
	channelNameEmojiToken,
	findChannelNameEmojiQuery,
	hasChannelNameEmoji,
	insertIntoChannelName,
} from '@fluxer/schema/src/primitives/ChannelNameEmoji';
import {useLingui} from '@lingui/react/macro';
import {SmileyIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useMemo, useRef, useState} from 'react';
import type {UseFormRegisterReturn} from 'react-hook-form';

const MAX_SUGGESTIONS = 8;

/** The text a picked emoji puts in a channel name: the custom token, or the unicode character. */
export function channelNameTextForEmoji(emoji: FlatEmoji): string {
	if (emoji.id) {
		return channelNameEmojiToken({id: emoji.id, name: emoji.name, animated: emoji.animated});
	}
	return getSkinTonedSurrogate(emoji);
}

/** The channel whose emoji rules apply to a name field: the channel itself, else any channel of the community. */
export function emojiContextChannelId(channelId: string | null | undefined, guildId: string | null | undefined) {
	if (channelId) return channelId;
	if (!guildId) return null;
	return Channels.getGuildChannels(guildId)[0]?.id ?? null;
}

type InputProps = Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'rightElement' | 'footer' | 'ref'>;

interface ChannelNameFieldProps extends InputProps {
	/** `form.register('name')` from the caller's form. */
	registration: UseFormRegisterReturn;
	/** The current name (`form.watch('name')`). */
	value: string;
	/** Writes a new name into the form (e.g. `form.setValue('name', v, {shouldDirty: true})`). */
	onValueChange: (value: string) => void;
	/** The channel being edited, or one in the community for a new channel; decides which emoji can be used. */
	emojiChannelId: string | null;
}

const EmojiSuggestion = observer(function EmojiSuggestion({
	emoji,
	active,
	onPick,
	onHover,
}: {
	emoji: FlatEmoji;
	active: boolean;
	onPick: () => void;
	onHover: () => void;
}) {
	return (
		<button
			type="button"
			role="option"
			aria-selected={active}
			tabIndex={-1}
			className={clsx(styles.suggestion, active && styles.suggestionActive)}
			onMouseDown={(event) => {
				event.preventDefault();
				onPick();
			}}
			onMouseEnter={onHover}
			data-flx="channel.channel-name-field.suggestion"
		>
			{emoji.id ? (
				<img
					src={emoji.url}
					alt=""
					aria-hidden={true}
					className={styles.suggestionIcon}
					draggable={false}
					data-flx="channel.channel-name-field.suggestion-icon"
				/>
			) : (
				<span className={styles.suggestionSurrogate} aria-hidden={true} data-flx="channel.channel-name-field.surrogate">
					{getSkinTonedSurrogate(emoji)}
				</span>
			)}
			<span data-flx="channel.channel-name-field.suggestion-name">{`:${emoji.name}:`}</span>
		</button>
	);
});

/**
 * A channel name input that can hold emoji: an emoji button opens the emoji picker, and typing
 * `:name` offers matching emoji. A custom emoji goes in as its `<:name:id>` / `<a:name:id>` token, a
 * unicode emoji as the character. Since an input cannot draw images, a preview line under the
 * field shows the name as the channel list will.
 */
export const ChannelNameField = observer(function ChannelNameField({
	registration,
	value,
	onValueChange,
	emojiChannelId,
	onKeyDown,
	...inputProps
}: ChannelNameFieldProps) {
	const {i18n} = useLingui();
	const inputRef = useRef<HTMLInputElement | null>(null);
	const [cursor, setCursor] = useState<number | null>(null);
	const [activeIndex, setActiveIndex] = useState(0);
	const [dismissedAt, setDismissedAt] = useState<number | null>(null);
	const channel = emojiChannelId ? (Channels.getChannel(emojiChannelId) ?? null) : null;
	const query = cursor == null ? null : findChannelNameEmojiQuery(value, cursor);
	const suggestions = useMemo(
		() => (query && dismissedAt !== query.start ? Emoji.search(channel, query.query, MAX_SUGGESTIONS) : []),
		[channel, query?.query, query?.start, dismissedAt],
	);
	const syncCursor = useCallback(() => {
		const input = inputRef.current;
		setCursor(input ? input.selectionStart : null);
	}, []);
	const insert = useCallback(
		(text: string, start: number, end: number) => {
			const next = insertIntoChannelName(value, start, end, text);
			onValueChange(next.value);
			setCursor(next.cursor);
			setActiveIndex(0);
			requestAnimationFrame(() => {
				const input = inputRef.current;
				if (!input) return;
				input.focus();
				input.setSelectionRange(next.cursor, next.cursor);
			});
		},
		[onValueChange, value],
	);
	const pickSuggestion = useCallback(
		(emoji: FlatEmoji) => {
			if (!query || cursor == null) return;
			insert(channelNameTextForEmoji(emoji), query.start, cursor);
		},
		[cursor, insert, query],
	);
	const handlePickerSelect = useCallback(
		(emoji: FlatEmoji) => {
			const input = inputRef.current;
			const start = input?.selectionStart ?? value.length;
			const end = input?.selectionEnd ?? start;
			insert(channelNameTextForEmoji(emoji), start, end);
		},
		[insert, value.length],
	);
	const handleKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLInputElement>) => {
			if (suggestions.length > 0) {
				if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
					event.preventDefault();
					const step = event.key === 'ArrowDown' ? 1 : -1;
					setActiveIndex((index) => (index + step + suggestions.length) % suggestions.length);
					return;
				}
				if (event.key === 'Enter' || event.key === 'Tab') {
					event.preventDefault();
					pickSuggestion(suggestions[Math.min(activeIndex, suggestions.length - 1)]);
					return;
				}
				if (event.key === 'Escape' && query) {
					event.preventDefault();
					event.stopPropagation();
					setDismissedAt(query.start);
					return;
				}
			}
			onKeyDown?.(event);
		},
		[activeIndex, onKeyDown, pickSuggestion, query, suggestions],
	);
	const showSuggestions = suggestions.length > 0;
	const footer = (
		<>
			{showSuggestions && (
				<div
					role="listbox"
					aria-label={i18n._(PICK_EMOJI_DESCRIPTOR)}
					className={styles.suggestions}
					data-flx="channel.channel-name-field.suggestions"
				>
					{suggestions.map((emoji, index) => (
						<EmojiSuggestion
							key={emoji.id ?? emoji.uniqueName}
							emoji={emoji}
							active={index === Math.min(activeIndex, suggestions.length - 1)}
							onPick={() => pickSuggestion(emoji)}
							onHover={() => setActiveIndex(index)}
							data-flx="channel.channel-name-field.emoji-suggestion"
						/>
					))}
				</div>
			)}
			{hasChannelNameEmoji(value) && (
				<span className={styles.preview} aria-hidden={true} data-flx="channel.channel-name-field.preview">
					<ChannelNameText name={value} data-flx="channel.channel-name-field.preview-text" />
				</span>
			)}
		</>
	);
	const emojiButton = (
		<Popout
			position="bottom-end"
			render={({onClose}) => (
				<EmojiPickerPopout
					channelId={emojiChannelId}
					handleSelect={handlePickerSelect}
					onClose={onClose}
					data-flx="channel.channel-name-field.emoji-picker-popout"
				/>
			)}
			data-flx="channel.channel-name-field.popout"
		>
			<FocusRing offset={-2} data-flx="channel.channel-name-field.focus-ring">
				<button
					type="button"
					className={styles.emojiButton}
					aria-label={i18n._(PICK_EMOJI_DESCRIPTOR)}
					data-flx="channel.channel-name-field.emoji-button"
				>
					<SmileyIcon size={18} data-flx="channel.channel-name-field.smiley-icon" />
				</button>
			</FocusRing>
		</Popout>
	);
	return (
		<Input
			data-flx="channel.channel-name-field.input"
			{...inputProps}
			{...registration}
			ref={(element) => {
				inputRef.current = element;
				registration.ref(element);
			}}
			onChange={(event) => {
				void registration.onChange(event);
				setCursor(event.target.selectionStart);
				setActiveIndex(0);
			}}
			onSelect={syncCursor}
			onKeyDown={handleKeyDown}
			onBlur={(event) => {
				void registration.onBlur(event);
				setCursor(null);
			}}
			aria-autocomplete="list"
			aria-expanded={showSuggestions}
			rightElement={emojiButton}
			footer={footer}
		/>
	);
});
