// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Community tags (charles/fluxer-native#1530): a community may set a short TAG (text plus an optional badge), and a
 * member may wear one community's tag after their name everywhere. These are the rules both halves share; the client
 * runs the same table (`packages/constants/fixtures/guild_tags/text_validation.json`).
 */

/** The fewest and most graphemes (user-perceived characters, Unicode extended grapheme clusters) a tag text has. */
export const GUILD_TAG_TEXT_MIN_GRAPHEMES = 1;
export const GUILD_TAG_TEXT_MAX_GRAPHEMES = 4;
/** The most code points one grapheme of a tag text may hold: a base letter or digit and its marks or joined letters. */
export const GUILD_TAG_TEXT_MAX_CODE_POINTS_PER_GRAPHEME = 5;
/**
 * The most combining marks one grapheme may carry. Three, not two: pointed Hebrew (a letter with dagesh, shin dot and a
 * vowel, `שָּׁ`) and Tibetan stacks (`སྒྲུ`, whose subjoined letters are marks) need three; Vietnamese and Devanagari
 * need at most two. More is only ever stacking decoration ("zalgo").
 */
export const GUILD_TAG_TEXT_MAX_MARKS_PER_GRAPHEME = 3;
/** The longest raw `text` a request may send (UTF-16 code units), checked before normalisation. */
export const GUILD_TAG_TEXT_MAX_INPUT_LENGTH = 64;

/** Why a tag text was refused, in the order the checks run. */
export type GuildTagTextRefusal =
	| 'not_a_string'
	| 'too_long'
	| 'empty'
	| 'too_many_graphemes'
	| 'invisible_or_format_character'
	| 'not_letter_or_digit'
	| 'grapheme_too_long'
	| 'enclosing_or_overlay_mark'
	| 'too_many_marks';

export type GuildTagTextResult = {ok: true; text: string} | {ok: false; reason: GuildTagTextRefusal};

/**
 * Code points refused anywhere in a tag text, whatever their general category: every default-ignorable code point
 * (zero-width space and joiners, bidi controls and overrides, variation selectors, soft hyphen, the combining grapheme
 * joiner, Hangul fillers, tag characters...), and every control (Cc), format (Cf), surrogate (Cs), private-use (Co)
 * and unassigned (Cn) code point.
 */
const REFUSED_CODE_POINT = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u;
/** The first code point of every grapheme: a letter (L*) or a number (N*). */
const GRAPHEME_BASE = /^[\p{L}\p{N}]$/u;
/**
 * Every later code point of a grapheme: a letter, a number, or a non-spacing (Mn) or spacing (Mc) mark, such as a
 * combining accent or a vowel sign. Enclosing marks (Me: keycaps, circles, the prohibition sign) are refused.
 */
const GRAPHEME_REST = /^[\p{L}\p{N}\p{Mn}\p{Mc}]$/u;
const MARK = /^[\p{Mn}\p{Mc}]$/u;
/**
 * Marks refused although they are Mn or Mc: enclosing marks and the combining overlays that strike or slash a letter
 * (U+0334-U+0338, U+20D2-U+20F0, which also holds the enclosing keycap and circle marks).
 */
// biome-ignore lint/suspicious/noMisleadingCharacterClass: ranges of combining marks, matched one code point at a time on purpose
const OVERLAY_OR_ENCLOSING = /[\p{Me}\u0334-\u0338\u20D2-\u20F0]/u;

let segmenter: Intl.Segmenter | null = null;

function graphemes(text: string): Array<string> {
	segmenter ??= new Intl.Segmenter(undefined, {granularity: 'grapheme'});
	return Array.from(segmenter.segment(text), (segment) => segment.segment);
}

/**
 * The tag text rule. The input is normalised to NFKC first (so full-width `ＣＵＢＥ` becomes `CUBE`, and a decomposed
 * `É` is composed), case is kept, nothing is trimmed. The normalised text must then be 1 to 4 graphemes, each one a
 * letter or digit of any script (Unicode general category L* or N*) followed by at most 4 further letters, digits or
 * marks (Mn or Mc only, at most 3 marks). Refused: enclosing marks (keycaps `1⃣`, `A⃝`) and strike or slash overlays
 * (`a̶`), whitespace and separators anywhere (`a b`), punctuation (`a.b`), symbols including every emoji,
 * a mark with no base letter, control and format characters, and every default-ignorable code point (zero-width
 * space or joiner, bidi overrides, variation selectors, Hangul fillers). Answers the normalised text to store.
 */
export function validateGuildTagText(input: unknown): GuildTagTextResult {
	if (typeof input !== 'string') return {ok: false, reason: 'not_a_string'};
	if (input.length > GUILD_TAG_TEXT_MAX_INPUT_LENGTH) return {ok: false, reason: 'too_long'};
	const text = input.normalize('NFKC');
	if (text.length === 0) return {ok: false, reason: 'empty'};
	if (REFUSED_CODE_POINT.test(text)) return {ok: false, reason: 'invisible_or_format_character'};
	const clusters = graphemes(text);
	if (clusters.length < GUILD_TAG_TEXT_MIN_GRAPHEMES) return {ok: false, reason: 'empty'};
	if (clusters.length > GUILD_TAG_TEXT_MAX_GRAPHEMES) return {ok: false, reason: 'too_many_graphemes'};
	if (OVERLAY_OR_ENCLOSING.test(text)) return {ok: false, reason: 'enclosing_or_overlay_mark'};
	for (const cluster of clusters) {
		const codePoints = Array.from(cluster);
		if (!GRAPHEME_BASE.test(codePoints[0]!)) return {ok: false, reason: 'not_letter_or_digit'};
		for (const codePoint of codePoints.slice(1)) {
			if (!GRAPHEME_REST.test(codePoint)) return {ok: false, reason: 'not_letter_or_digit'};
		}
		if (codePoints.length > GUILD_TAG_TEXT_MAX_CODE_POINTS_PER_GRAPHEME)
			return {ok: false, reason: 'grapheme_too_long'};
		if (codePoints.filter((codePoint) => MARK.test(codePoint)).length > GUILD_TAG_TEXT_MAX_MARKS_PER_GRAPHEME) {
			return {ok: false, reason: 'too_many_marks'};
		}
	}
	return {ok: true, text};
}

export function isValidGuildTagText(input: unknown): boolean {
	return validateGuildTagText(input).ok;
}

/** The limit key: 1 lets a user wear a community tag (default), 0 refuses `PUT /users/@me/guild-tag` with a guild. */
export const GUILD_TAGS_FEATURE_KEY = 'feature_guild_tags';

/**
 * How often a community may set, change or remove its tag (`PUT` and `DELETE /guilds/{g}/tag` together), shared by
 * everyone who manages it: each one sends `GUILD_UPDATE` and `GUILD_TAG_UPDATE` to the community, and a removal queues
 * the walk over its wearers.
 */
export const GUILD_TAG_EDITS: Readonly<{limit: number; windowMs: number}> = Object.freeze({
	limit: 6,
	windowMs: 600_000,
});

/**
 * How long a process serves a community's resolved tag, and a user's worn community, from its own cache. Another API
 * process may send the old tag for up to this long after a change; the process that made the change forgets it at
 * once.
 */
export const GUILD_TAG_CACHE_TTL_MS = 30_000;
/** The most communities' tags one process caches (least recently used dropped first). */
export const GUILD_TAG_CACHE_MAX = 10_000;
/** The most users' worn communities one process caches (least recently used dropped first). */
export const GUILD_TAG_WORN_CACHE_MAX = 100_000;
/**
 * How long after an edit its walk runs (`tag_edit`, which sends each wearer their own updates): past every process's
 * tag cache, so the user objects it sends are the last word over any an API process built meanwhile from the previous
 * tag. Edits within this time walk the wearers once (an earlier edit's job finds a later one recorded).
 */
export const GUILD_TAG_EDIT_WALK_DELAY_MS = GUILD_TAG_CACHE_TTL_MS + 5_000;
/** A tag job still in the ledger this long after it was queued is queued again by the per-minute cron. */
export const GUILD_TAG_JOB_RETRY_MS = 900_000;
/** Wearers cleared per page of a removal walk, and ledger entries the cron takes per run. */
export const GUILD_TAG_BATCH = 100;
