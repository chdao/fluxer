// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Custom emoji in channel names.
 *
 * A channel name may hold the same custom emoji token messages use: `<:name:id>` (static) or
 * `<a:name:id>` (animated). The token is stored verbatim in `channel.name`; clients that can
 * draw images draw it, and plain-text places show `:name:` instead.
 */

const CUSTOM_EMOJI_TOKEN_SOURCE = '<(a)?:([A-Za-z0-9_]{2,32}):([1-9][0-9]{0,19})>';

/** Matches every custom emoji token in a string (global; reset `lastIndex` or use the helpers). */
export function createChannelNameEmojiRegex(): RegExp {
	return new RegExp(CUSTOM_EMOJI_TOKEN_SOURCE, 'g');
}

export type ChannelNamePiece =
	| {kind: 'text'; text: string}
	| {kind: 'emoji'; id: string; name: string; animated: boolean; token: string};

/** Splits a channel name into text and custom emoji pieces, in order. Malformed tokens stay text. */
export function parseChannelNameEmoji(name: string): Array<ChannelNamePiece> {
	const pieces: Array<ChannelNamePiece> = [];
	const regex = createChannelNameEmojiRegex();
	let last = 0;
	for (let match = regex.exec(name); match !== null; match = regex.exec(name)) {
		if (match.index > last) pieces.push({kind: 'text', text: name.slice(last, match.index)});
		pieces.push({kind: 'emoji', id: match[3], name: match[2], animated: match[1] === 'a', token: match[0]});
		last = match.index + match[0].length;
	}
	if (last < name.length) pieces.push({kind: 'text', text: name.slice(last)});
	return pieces;
}

export function hasChannelNameEmoji(name: string): boolean {
	return createChannelNameEmojiRegex().test(name);
}

/** The name for places that cannot draw images: each custom emoji token becomes `:name:`. */
export function channelNamePlainText(name: string): string {
	return name.replace(createChannelNameEmojiRegex(), (_token, _animated, emojiName: string) => `:${emojiName}:`);
}

/**
 * Applies `transform` to the text between custom emoji tokens and keeps the tokens verbatim.
 * Used by name sanitizers that would otherwise strip `<`, `:` and `>` or lowercase the token.
 */
export function mapChannelNameText(name: string, transform: (text: string) => string): string {
	return parseChannelNameEmoji(name)
		.map((piece) => (piece.kind === 'emoji' ? piece.token : transform(piece.text)))
		.join('');
}

/** The token for a custom emoji, as messages write it. */
export function channelNameEmojiToken(emoji: {id: string; name: string; animated?: boolean}): string {
	return `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`;
}

const EMOJI_QUERY_REGEX = /(^|[^A-Za-z0-9_:<])(:([A-Za-z0-9_]{2,32}))$/;

/**
 * The `:name` being typed just before the cursor in a channel name field, if any: `start` is the
 * index of its `:`. A completed `:name:` or the inside of a `<:name:id>` token is not a query.
 */
export function findChannelNameEmojiQuery(value: string, cursor: number): {start: number; query: string} | null {
	const before = value.slice(0, cursor);
	const match = EMOJI_QUERY_REGEX.exec(before);
	if (!match) return null;
	return {start: before.length - match[2].length, query: match[3]};
}

/** Replaces `value[start, end)` with `insert`; returns the new value and the cursor after the insert. */
export function insertIntoChannelName(
	value: string,
	start: number,
	end: number,
	insert: string,
): {value: string; cursor: number} {
	const from = Math.max(0, Math.min(start, value.length));
	const to = Math.max(from, Math.min(end, value.length));
	return {value: value.slice(0, from) + insert + value.slice(to), cursor: from + insert.length};
}
