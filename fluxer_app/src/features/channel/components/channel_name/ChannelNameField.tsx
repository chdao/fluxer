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
	type ChannelNamePin,
	channelNameEditRange,
	channelNameEmojiMapLookup,
	channelNameEmojiToken,
	channelNameEmojiTokensByName,
	channelNameFromPlainText,
	channelNameGuildEmojiByName,
	channelNamePlainTextWithPins,
	findChannelNameEmojiQuery,
	hasChannelNameEmoji,
	insertIntoChannelName,
	moveChannelNamePins,
} from '@fluxer/schema/src/primitives/ChannelNameEmoji';
import {useLingui} from '@lingui/react/macro';
import {SmileyIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useMemo, useRef, useState} from 'react';
import type {UseFormRegisterReturn} from 'react-hook-form';

const MAX_SUGGESTIONS = 8;
const PLAIN_EMOJI_NAME_REGEX = /^[A-Za-z0-9_]{2,32}$/;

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
	/** The current name as saved, custom emoji as tokens (`form.watch('name')`). */
	value: string;
	/** Writes a new name, custom emoji as tokens, into the form (e.g. `form.setValue('name', v, {shouldDirty: true})`). */
	onValueChange: (value: string) => void;
	/** The longest saved name (tokens counted in full); the field refuses edits that would pass it. */
	maxLength?: number;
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
 * `:name` offers matching emoji. The input shows a custom emoji as plain `:name:` text, while the
 * value given to the form keeps the `<:name:id>` / `<a:name:id>` token: the field remembers which
 * token each name stands for (from the name it opened with and from every pick), and a typed
 * `:name:` of a custom emoji usable here becomes its token too. A unicode emoji goes in as the
 * character. Since an input cannot draw images, a preview line under the field shows the name as
 * the channel list will.
 */
export const ChannelNameField = observer(function ChannelNameField({
	registration,
	value,
	onValueChange,
	emojiChannelId,
	maxLength,
	onKeyDown,
	...inputProps
}: ChannelNameFieldProps) {
	const {i18n} = useLingui();
	const {ref: _registerRef, onChange: _registerOnChange, onBlur: _registerOnBlur, ...registrationRest} = registration;
	const inputRef = useRef<HTMLInputElement | null>(null);
	// Each custom emoji in the input is a `:name:` pinned to its token, so two emoji of the same
	// name keep their own ids; the name map is only the fallback for a `:name:` typed by hand.
	const knownRef = useRef<Map<string, string> | null>(null);
	knownRef.current ??= channelNameEmojiTokensByName(value);
	const [shown, setShown] = useState(() => ({...channelNamePlainTextWithPins(value), saved: value}));
	if (shown.saved !== value) {
		// The form changed the name itself (e.g. a reset): show it again and learn its tokens.
		channelNameEmojiTokensByName(value, knownRef.current);
		setShown({...channelNamePlainTextWithPins(value), saved: value});
	}
	const current = shown.saved === value ? shown : {...channelNamePlainTextWithPins(value), saved: value};
	const text = current.text;
	const savedRef = useRef(value);
	savedRef.current = value;
	// What react-hook-form holds as the field's element: it reads the saved name (with tokens),
	// never the plain text the input shows, and can still focus the input on an error.
	const formFieldRef = useMemo(
		() => ({
			get value() {
				return savedRef.current;
			},
			set value(_next: string) {},
			focus: () => inputRef.current?.focus(),
			select: () => inputRef.current?.select(),
		}),
		[],
	);
	const [cursor, setCursor] = useState<number | null>(null);
	const [activeIndex, setActiveIndex] = useState(0);
	const [dismissedAt, setDismissedAt] = useState<number | null>(null);
	const channel = emojiChannelId ? (Channels.getChannel(emojiChannelId) ?? null) : null;
	const query = cursor == null ? null : findChannelNameEmojiQuery(text, cursor);
	const suggestions = useMemo(
		() => (query && dismissedAt !== query.start ? Emoji.search(channel, query.query, MAX_SUGGESTIONS) : []),
		[channel, query?.query, query?.start, dismissedAt],
	);
	// A hand-typed `:name:` resolves as the server does: this community's custom emoji of exactly
	// that name, the lowest id when several share it.
	const guildEmojis = channel?.guildId ? Emoji.getGuildEmoji(channel.guildId) : null;
	const guildTokens = useMemo(() => channelNameGuildEmojiByName(guildEmojis ?? []), [guildEmojis]);
	/**
	 * Shows `nextText` and saves its token form. Returns false, changing nothing, if that would grow
	 * the saved name past `maxLength` (as a native maxLength refuses typing, but counting tokens).
	 */
	const commit = useCallback(
		(nextText: string, pins: Array<ChannelNamePin>, known: Map<string, string>) => {
			const saved = channelNameFromPlainText(nextText, {
				pins,
				known: channelNameEmojiMapLookup(known),
				resolve: (name) => guildTokens.get(name),
				maxLength,
			});
			if (maxLength != null && saved.length > maxLength && saved.length > value.length) return false;
			knownRef.current = known;
			setShown({text: nextText, pins, saved});
			if (saved !== value) onValueChange(saved);
			return true;
		},
		[guildTokens, maxLength, onValueChange, value],
	);
	const syncCursor = useCallback(() => {
		const input = inputRef.current;
		setCursor(input ? input.selectionStart : null);
	}, []);
	const insertEmoji = useCallback(
		(emoji: FlatEmoji, start: number, end: number) => {
			const known = new Map(knownRef.current ?? []);
			let insertText = channelNameTextForEmoji(emoji);
			let token: string | null = null;
			if (emoji.id && PLAIN_EMOJI_NAME_REGEX.test(emoji.name)) {
				token = insertText;
				known.set(emoji.name, token);
				insertText = `:${emoji.name}:`;
			}
			const next = insertIntoChannelName(text, start, end, insertText);
			const from = next.cursor - insertText.length;
			const to = from + text.length + insertText.length - next.value.length;
			const pins = moveChannelNamePins(current.pins, from, to, insertText.length);
			if (token) pins.push({start: from, end: next.cursor, token});
			if (!commit(next.value, pins, known)) return;
			setCursor(next.cursor);
			setActiveIndex(0);
			requestAnimationFrame(() => {
				const input = inputRef.current;
				if (!input) return;
				input.focus();
				input.setSelectionRange(next.cursor, next.cursor);
			});
		},
		[commit, current.pins, text],
	);
	const pickSuggestion = useCallback(
		(emoji: FlatEmoji) => {
			if (!query || cursor == null) return;
			insertEmoji(emoji, query.start, cursor);
		},
		[cursor, insertEmoji, query],
	);
	const handlePickerSelect = useCallback(
		(emoji: FlatEmoji) => {
			const input = inputRef.current;
			const start = input?.selectionStart ?? text.length;
			const end = input?.selectionEnd ?? start;
			insertEmoji(emoji, start, end);
		},
		[insertEmoji, text.length],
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
			{...registrationRest}
			value={text}
			ref={(element) => {
				inputRef.current = element;
				registration.ref(element ? formFieldRef : null);
			}}
			onChange={(event) => {
				const nextText = event.target.value;
				const edit = channelNameEditRange(text, nextText);
				const pins = moveChannelNamePins(current.pins, edit.from, edit.to, edit.insertedLength);
				if (!commit(nextText, pins, knownRef.current ?? new Map())) return;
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
