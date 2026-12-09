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
 * The custom emoji tokens in a channel name keyed by emoji name; when one name appears with
 * different ids, the last one wins. Only a fallback for a `:name:` not tied to a position.
 */
export function channelNameEmojiTokensByName(name: string, into?: Map<string, string>): Map<string, string> {
	const tokens = into ?? new Map<string, string>();
	for (const piece of parseChannelNameEmoji(name)) {
		if (piece.kind === 'emoji') tokens.set(piece.name, piece.token);
	}
	return tokens;
}

/** Each emoji name's tokens in a channel name, in the order they appear. */
export function channelNameEmojiTokensInOrder(name: string): Map<string, Array<string>> {
	const tokens = new Map<string, Array<string>>();
	for (const piece of parseChannelNameEmoji(name)) {
		if (piece.kind !== 'emoji') continue;
		const list = tokens.get(piece.name);
		if (list) list.push(piece.token);
		else tokens.set(piece.name, [piece.token]);
	}
	return tokens;
}

/** A custom emoji token, or a `:name:` (group 4 is the name). Tokens are matched so their insides are never read as `:name:`. */
const PLAIN_EMOJI_REGEX_SOURCE = `${CUSTOM_EMOJI_TOKEN_SOURCE}|:([A-Za-z0-9_]{2,32}):`;

/**
 * Finds the token for the `occurrence`-th (0-based) `:name:` of that name in the text, or nothing.
 */
export type ChannelNameEmojiLookup = (name: string, occurrence: number) => string | null | undefined;

/** A lookup by position: the k-th `:name:` takes the k-th token of that name, else the last one. */
export function channelNameEmojiPositionalLookup(
	tokens: ReadonlyMap<string, ReadonlyArray<string>>,
): ChannelNameEmojiLookup {
	return (name, occurrence) => {
		const list = tokens.get(name);
		if (!list || list.length === 0) return null;
		return list[Math.min(occurrence, list.length - 1)];
	};
}

/** A lookup by name alone. */
export function channelNameEmojiMapLookup(tokens: ReadonlyMap<string, string>): ChannelNameEmojiLookup {
	return (name) => tokens.get(name);
}

/** A custom emoji tied to the `:name:` at `[start, end)` of a field's plain text. */
export interface ChannelNamePin {
	start: number;
	end: number;
	token: string;
}

export interface ChannelNameFromPlainTextOptions {
	/** `:name:` ranges that stand for a given token (e.g. picks, or the emoji the name opened with). */
	pins?: ReadonlyArray<ChannelNamePin>;
	/** Tokens that always apply to a `:name:` not covered by a pin. */
	known?: ChannelNameEmojiLookup;
	/** Tokens tried after `known` (e.g. a guild custom emoji of that exact name); used only if they fit. */
	resolve?: ChannelNameEmojiLookup;
	/**
	 * The longest name allowed. Pins and `known` tokens are always used; a resolved token is used
	 * only if it still fits, else it stays literal `:name:` text. A token is never cut.
	 */
	maxLength?: number;
}

function pinName(token: string): string | null {
	const piece = parseChannelNameEmoji(token);
	return piece.length === 1 && piece[0].kind === 'emoji' ? piece[0].name : null;
}

/** The pins that still cover their `:name:` text, in order, without overlaps. */
function validPins(text: string, pins: ReadonlyArray<ChannelNamePin>): Array<ChannelNamePin & {name: string}> {
	const result: Array<ChannelNamePin & {name: string}> = [];
	let lastEnd = 0;
	for (const pin of [...pins].sort((x, y) => x.start - y.start)) {
		const name = pinName(pin.token);
		if (name === null || pin.start < lastEnd || text.slice(pin.start, pin.end) !== `:${name}:`) continue;
		result.push({...pin, name});
		lastEnd = pin.end;
	}
	return result;
}

/**
 * Turns the plain text a channel name field shows (`General :PlantRub:`) back into the name to
 * save (`General <a:PlantRub:1561987686485458968>`): each pinned `:name:` becomes its token, and any
 * other `:name:` the token `known` or `resolve` finds. Other `:word:` text, unicode emoji and tokens
 * already in the text stay as they are.
 */
export function channelNameFromPlainText(text: string, options: ChannelNameFromPlainTextOptions = {}): string {
	const parts: Array<{text: string; token?: string; optional?: boolean}> = [];
	const occurrences = new Map<string, number>();
	const nextOccurrence = (name: string) => {
		const occurrence = occurrences.get(name) ?? 0;
		occurrences.set(name, occurrence + 1);
		return occurrence;
	};
	let length = text.length;
	const scan = (segment: string) => {
		const regex = new RegExp(PLAIN_EMOJI_REGEX_SOURCE, 'g');
		let last = 0;
		for (let match = regex.exec(segment); match !== null; match = regex.exec(segment)) {
			const emojiName = match[4];
			if (emojiName === undefined) continue;
			const occurrence = nextOccurrence(emojiName);
			const knownToken = options.known?.(emojiName, occurrence) ?? undefined;
			const token = knownToken ?? options.resolve?.(emojiName, occurrence) ?? undefined;
			if (!token) {
				// Let the closing `:` open the next `:name:` (`:word:PlantRub:`).
				regex.lastIndex = match.index + emojiName.length + 1;
				continue;
			}
			if (match.index > last) parts.push({text: segment.slice(last, match.index)});
			parts.push({text: match[0], token, optional: knownToken === undefined});
			if (knownToken !== undefined) length += token.length - match[0].length;
			last = match.index + match[0].length;
		}
		if (last < segment.length) parts.push({text: segment.slice(last)});
	};
	let position = 0;
	for (const pin of validPins(text, options.pins ?? [])) {
		scan(text.slice(position, pin.start));
		nextOccurrence(pin.name);
		parts.push({text: text.slice(pin.start, pin.end), token: pin.token, optional: false});
		length += pin.token.length - (pin.end - pin.start);
		position = pin.end;
	}
	scan(text.slice(position));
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

/** A name's plain text, with a pin for each custom emoji it holds. */
export function channelNamePlainTextWithPins(name: string): {text: string; pins: Array<ChannelNamePin>} {
	let text = '';
	const pins: Array<ChannelNamePin> = [];
	for (const piece of parseChannelNameEmoji(name)) {
		if (piece.kind === 'text') {
			text += piece.text;
			continue;
		}
		const plain = `:${piece.name}:`;
		pins.push({start: text.length, end: text.length + plain.length, token: piece.token});
		text += plain;
	}
	return {text, pins};
}

/** The edit that turned `before` into `after`: `before[from, to)` was replaced by `insertedLength` characters. */
export function channelNameEditRange(
	before: string,
	after: string,
): {from: number; to: number; insertedLength: number} {
	let prefix = 0;
	const shortest = Math.min(before.length, after.length);
	while (prefix < shortest && before[prefix] === after[prefix]) prefix++;
	let suffix = 0;
	while (suffix < shortest - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
		suffix++;
	}
	return {from: prefix, to: before.length - suffix, insertedLength: after.length - suffix - prefix};
}

/** Moves pins past an edit that replaced `[from, to)` with `insertedLength` characters; pins it touched are dropped. */
export function moveChannelNamePins(
	pins: ReadonlyArray<ChannelNamePin>,
	from: number,
	to: number,
	insertedLength: number,
): Array<ChannelNamePin> {
	const delta = insertedLength - (to - from);
	const moved: Array<ChannelNamePin> = [];
	for (const pin of pins) {
		if (pin.end <= from) moved.push(pin);
		else if (pin.start >= to) moved.push({...pin, start: pin.start + delta, end: pin.end + delta});
	}
	return moved;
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
 * the tokens of the channel's current name, by position (the k-th `:a:` takes the k-th `a` token,
 * else the last one), so a client that only shows the plain name keeps every emoji, ids included,
 * when it saves; then by the guild's custom emoji of exactly that name. When several guild emoji
 * share a name, the one with the lowest id (the oldest) wins. Anything else stays literal; tokens
 * already in the name are kept. The result may be longer than the submitted name.
 */
export function resolveSubmittedChannelName(
	submitted: string,
	options: {currentName?: string | null; guildEmojis?: ReadonlyArray<ChannelNameGuildEmoji>},
): string {
	if (!hasChannelNamePlainEmoji(submitted)) return submitted;
	const byName = channelNameGuildEmojiByName(options.guildEmojis ?? []);
	return channelNameFromPlainText(submitted, {
		known: channelNameEmojiPositionalLookup(channelNameEmojiTokensInOrder(options.currentName ?? '')),
		resolve: (name) => byName.get(name) ?? null,
	});
}

/** Each name's token among a guild's custom emoji; when several share a name, the lowest id wins. */
export function channelNameGuildEmojiByName(emojis: ReadonlyArray<ChannelNameGuildEmoji>): Map<string, string> {
	const lowest = new Map<string, ChannelNameGuildEmoji>();
	for (const emoji of emojis) {
		const existing = lowest.get(emoji.name);
		if (!existing || BigInt(emoji.id) < BigInt(existing.id)) lowest.set(emoji.name, emoji);
	}
	const tokens = new Map<string, string>();
	for (const [name, emoji] of lowest) {
		tokens.set(name, channelNameEmojiToken({id: String(emoji.id), name: emoji.name, animated: emoji.animated}));
	}
	return tokens;
}
