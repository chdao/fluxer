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

/**
 * The custom emoji tokens in a channel name keyed by emoji name, for a field that shows the name
 * as plain `:name:` text. When one name appears with different ids, the last one wins.
 */
export function channelNameEmojiTokensByName(name: string, into?: Map<string, string>): Map<string, string> {
	const tokens = into ?? new Map<string, string>();
	for (const piece of parseChannelNameEmoji(name)) {
		if (piece.kind === 'emoji') tokens.set(piece.name, piece.token);
	}
	return tokens;
}

/** A custom emoji token, or a `:name:` (group 1 is the name). Tokens are matched so their insides are never read as `:name:`. */
const PLAIN_EMOJI_REGEX_SOURCE = `${CUSTOM_EMOJI_TOKEN_SOURCE}|:([A-Za-z0-9_]{2,32}):`;

export interface ChannelNameFromPlainTextOptions {
	/** Finds the token for a `:name:` that is not in `known` (e.g. a usable custom emoji of that exact name). */
	resolve?: (name: string) => string | null | undefined;
	/**
	 * The longest name allowed. Names from `known` are always replaced; a resolved name is replaced
	 * only if its token still fits, else it stays literal `:name:` text. A token is never cut.
	 */
	maxLength?: number;
}

/**
 * Turns the plain text a channel name field shows (`General :PlantRub:`) back into the name to
 * save (`General <a:PlantRub:1561987686485458968>`): each `:name:` whose name is in `known`, or
 * that `resolve` finds, becomes its token. Other `:word:` text, unicode emoji and tokens already in
 * the text stay as they are.
 */
export function channelNameFromPlainText(
	text: string,
	known: ReadonlyMap<string, string>,
	options: ChannelNameFromPlainTextOptions = {},
): string {
	const regex = new RegExp(PLAIN_EMOJI_REGEX_SOURCE, 'g');
	const parts: Array<{text: string; token?: string; optional?: boolean}> = [];
	let last = 0;
	let length = text.length;
	for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
		const emojiName = match[4];
		if (emojiName === undefined) continue;
		const knownToken = known.get(emojiName);
		const token = knownToken ?? options.resolve?.(emojiName) ?? undefined;
		if (!token) {
			// Let the closing `:` open the next `:name:` (`:word:PlantRub:`).
			regex.lastIndex = match.index + emojiName.length + 1;
			continue;
		}
		if (match.index > last) parts.push({text: text.slice(last, match.index)});
		parts.push({text: match[0], token, optional: knownToken === undefined});
		if (knownToken !== undefined) length += token.length - match[0].length;
		last = match.index + match[0].length;
	}
	if (last < text.length) parts.push({text: text.slice(last)});
	const maxLength = options.maxLength ?? Number.POSITIVE_INFINITY;
	return parts
		.map((part) => {
			if (!part.token) return part.text;
			if (!part.optional) return part.token;
			const grown = length + part.token.length - part.text.length;
			if (grown > maxLength) return part.text;
			length = grown;
			return part.token;
		})
		.join('');
}

/**
 * The name fields of a channel object sent to clients: `name` is the plain text (`:name:` for each
 * custom emoji) so clients that do not know the token format still read it well, and `rich_name`
 * is the stored name with tokens, present only when the name holds at least one token.
 */
export function channelNameResponseFields<T extends string | null | undefined>(
	name: T,
): {name: T | string; rich_name?: string} {
	if (typeof name !== 'string' || !hasChannelNameEmoji(name)) return {name};
	return {name: channelNamePlainText(name), rich_name: name};
}

export interface ChannelNameGuildEmoji {
	id: string | bigint;
	name: string;
	animated: boolean;
}

/** Whether `text` has a `:name:` outside custom emoji tokens, i.e. something a submitted name could resolve. */
export function hasChannelNamePlainEmoji(text: string): boolean {
	const regex = new RegExp(PLAIN_EMOJI_REGEX_SOURCE, 'g');
	for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
		if (match[4] !== undefined) return true;
	}
	return false;
}

/**
 * Turns `:name:` in a channel name submitted by a client back into custom emoji tokens: first by
 * the tokens of the channel's current name (so a client that only shows the plain name keeps its
 * emoji when it saves), then by the guild's custom emoji of exactly that name. When several guild
 * emoji share a name, the one with the lowest id (the oldest) wins. Anything else stays literal;
 * tokens already in the name are kept. The result may be longer than the submitted name.
 */
export function resolveSubmittedChannelName(
	submitted: string,
	options: {currentName?: string | null; guildEmojis?: ReadonlyArray<ChannelNameGuildEmoji>},
): string {
	if (!hasChannelNamePlainEmoji(submitted)) return submitted;
	const known = channelNameEmojiTokensByName(options.currentName ?? '');
	const byName = new Map<string, ChannelNameGuildEmoji>();
	for (const emoji of options.guildEmojis ?? []) {
		const existing = byName.get(emoji.name);
		if (!existing || BigInt(emoji.id) < BigInt(existing.id)) byName.set(emoji.name, emoji);
	}
	return channelNameFromPlainText(submitted, known, {
		resolve: (name) => {
			const emoji = byName.get(name);
			return emoji ? channelNameEmojiToken({id: String(emoji.id), name: emoji.name, animated: emoji.animated}) : null;
		},
	});
}
