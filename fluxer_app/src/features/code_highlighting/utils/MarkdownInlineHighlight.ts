// SPDX-License-Identifier: AGPL-3.0-or-later

// The arborium Markdown grammar only covers block structure (headings, lists, fences), so inline
// Markdown comes back untagged. This adds the inline tags on top of the highlighted HTML.

const STRONG_TAG = 'a-st';
const EMPHASIS_TAG = 'a-em';
const STRIKETHROUGH_TAG = 'a-tx';
const CODE_TAG = 'a-co';
const LINK_TEXT_TAG = 'a-tr';
const URL_TAG = 'a-tu';

const MAX_INLINE_DEPTH = 8;
const MAX_LINK_DEPTH = 3;
const MAX_LINK_DESTINATION_LENGTH = 2048;
const MAX_LINK_DESTINATION_PARENTHESES = 32;

const HTML_TOKEN_RE = /<\/?[a-z][a-z0-9-]*>|&(?:lt|gt|amp|quot|apos|#39|#x27);|[<>&]|[^<>&]+/gi;
const HTML_ENTITIES: Readonly<Record<string, string>> = {
	'&lt;': '<',
	'&gt;': '>',
	'&amp;': '&',
	'&quot;': '"',
	'&apos;': "'",
	'&#39;': "'",
	'&#x27;': "'",
};
const FENCE_OPEN_RE = /^[ \t]*(?:>[ \t]?)*[ \t]*(`{3,}|~{3,})(.*)$/;
const SEGMENT_START_RE = /^[ \t]*(?:>|#{1,6}(?:[ \t]|$)|[-*+][ \t]|\d{1,9}[.)][ \t])/;
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const INDENTED_CODE_RE = /^(?: {4}| {0,3}\t)/;
const TABLE_ROW_RE = /^[ \t]*\|/;
const AUTOLINK_RE = /<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>/iy;
const BARE_URL_RE = /https?:\/\/[^\s<>]+/iy;
const ESCAPABLE_RE = /[!-/:-@[-`{-~]/;
const WHITESPACE_RE = /\s/u;
const PUNCTUATION_RE = /[\p{P}\p{S}]/u;
const WORD_RE = /[\p{L}\p{N}]/u;
const URL_TRAILING_PUNCTUATION_RE = /[.,;:!?'"*_~]/;

interface InlineSpan {
	start: number;
	end: number;
	tag: string;
}

interface Segment {
	start: number;
	end: number;
}

interface Delimiter {
	char: string;
	order: number;
	position: number;
	count: number;
	originalCount: number;
	canOpen: boolean;
	canClose: boolean;
	previous: Delimiter | null;
	next: Delimiter | null;
}

interface InlineAtoms {
	codeEnds: Map<number, number>;
	autolinkEnds: Map<number, number>;
	bracketEnds: Map<number, number>;
}

function pushTableCells(source: string, lineStart: number, lineEnd: number, segments: Array<Segment>): void {
	let cellStart = lineStart;
	for (let cursor = lineStart; cursor <= lineEnd; cursor += 1) {
		if (cursor < lineEnd && (source[cursor] !== '|' || source[cursor - 1] === '\\')) {
			continue;
		}
		if (cursor > cellStart) {
			segments.push({start: cellStart, end: cursor});
		}
		cellStart = cursor + 1;
	}
}

function findSegments(source: string): Array<Segment> {
	const segments: Array<Segment> = [];
	let segmentStart = -1;
	let segmentEnd = -1;
	let fence: {char: string; length: number} | null = null;
	let indentedCode = false;
	let inList = false;
	const flush = () => {
		if (segmentStart !== -1) {
			segments.push({start: segmentStart, end: segmentEnd});
		}
		segmentStart = -1;
	};
	let lineStart = 0;
	while (lineStart <= source.length) {
		const newline = source.indexOf('\n', lineStart);
		const lineEnd = newline === -1 ? source.length : newline;
		const contentEnd = lineEnd > lineStart && source[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
		const line = source.slice(lineStart, contentEnd);
		const blank = line.trim() === '';
		const fenceMatch = FENCE_OPEN_RE.exec(line);
		if (fence !== null) {
			if (
				fenceMatch !== null &&
				fenceMatch[1]![0] === fence.char &&
				fenceMatch[1]!.length >= fence.length &&
				fenceMatch[2]!.trim() === ''
			) {
				fence = null;
			}
		} else if (indentedCode && (blank || INDENTED_CODE_RE.test(line))) {
			flush();
		} else if (blank) {
			indentedCode = false;
			flush();
		} else {
			indentedCode = false;
			if (LIST_ITEM_RE.test(line)) {
				inList = true;
			} else if (!WHITESPACE_RE.test(line[0]!)) {
				inList = false;
			}
			if (segmentStart === -1 && !inList && INDENTED_CODE_RE.test(line)) {
				indentedCode = true;
			} else if (fenceMatch !== null && (fenceMatch[1]![0] !== '`' || !fenceMatch[2]!.includes('`'))) {
				flush();
				fence = {char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length};
			} else if (TABLE_ROW_RE.test(line)) {
				flush();
				pushTableCells(source, lineStart, contentEnd, segments);
			} else {
				if (SEGMENT_START_RE.test(line)) {
					flush();
				}
				if (segmentStart === -1) {
					segmentStart = lineStart;
				}
				segmentEnd = contentEnd;
				if (HEADING_RE.test(line)) {
					flush();
				}
			}
		}
		if (newline === -1) {
			break;
		}
		lineStart = newline + 1;
	}
	flush();
	return segments;
}

function countRun(source: string, start: number, end: number): number {
	let cursor = start + 1;
	while (cursor < end && source[cursor] === source[start]) {
		cursor += 1;
	}
	return cursor - start;
}

function firstAtOrAfter(positions: ReadonlyArray<number>, minimum: number): number {
	let low = 0;
	let high = positions.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (positions[middle]! < minimum) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}
	return low < positions.length ? positions[low]! : -1;
}

function matchStickyLength(pattern: RegExp, source: string, start: number, end: number): number {
	pattern.lastIndex = start;
	const match = pattern.exec(source);
	return match === null ? 0 : Math.min(match[0].length, end - start);
}

// Code spans and autolinks bind tighter than links and emphasis, so they and the bracket pairs
// are resolved once per segment; every later lookup is then constant time.
function scanAtoms(source: string, start: number, end: number, atoms: InlineAtoms): void {
	const backtickRuns = new Map<number, Array<number>>();
	for (let cursor = start; cursor < end; cursor += 1) {
		if (source[cursor] !== '`') {
			continue;
		}
		const length = countRun(source, cursor, end);
		const positions = backtickRuns.get(length);
		if (positions === undefined) {
			backtickRuns.set(length, [cursor]);
		} else {
			positions.push(cursor);
		}
		cursor += length - 1;
	}
	const openBrackets: Array<number> = [];
	let cursor = start;
	while (cursor < end) {
		const char = source[cursor]!;
		if (char === '\\' && cursor + 1 < end && ESCAPABLE_RE.test(source[cursor + 1]!)) {
			cursor += 2;
		} else if (char === '`') {
			const length = countRun(source, cursor, end);
			const positions = backtickRuns.get(length);
			const closing = positions === undefined ? -1 : firstAtOrAfter(positions, cursor + length);
			if (closing !== -1) {
				atoms.codeEnds.set(cursor, closing + length);
			}
			cursor = closing === -1 ? cursor + length : closing + length;
		} else if (char === '<') {
			const length = matchStickyLength(AUTOLINK_RE, source, cursor, end);
			if (length > 0 && source[cursor + length - 1] === '>') {
				atoms.autolinkEnds.set(cursor, cursor + length);
				cursor += length;
			} else {
				cursor += 1;
			}
		} else {
			if (char === '[') {
				openBrackets.push(cursor);
			} else if (char === ']' && openBrackets.length > 0) {
				atoms.bracketEnds.set(openBrackets.pop()!, cursor);
			}
			cursor += 1;
		}
	}
}

function findLinkDestination(
	source: string,
	open: number,
	end: number,
	atoms: InlineAtoms,
): {urlStart: number; urlEnd: number; close: number} | null {
	const limit = Math.min(end, open + MAX_LINK_DESTINATION_LENGTH);
	let cursor = open + 1;
	while (cursor < limit && (source[cursor] === ' ' || source[cursor] === '\t')) {
		cursor += 1;
	}
	const urlStart = cursor;
	if (source[cursor] === '<') {
		while (cursor < limit && source[cursor] !== '>' && source[cursor] !== '\n') {
			cursor += 1;
		}
		if (cursor >= limit || source[cursor] !== '>') {
			return null;
		}
		cursor += 1;
	} else {
		let depth = 0;
		while (cursor < limit) {
			const char = source[cursor]!;
			if (atoms.codeEnds.has(cursor)) {
				return null;
			}
			if (char === '\\') {
				cursor += 2;
				continue;
			}
			if (WHITESPACE_RE.test(char)) {
				break;
			}
			if (char === '(') {
				depth += 1;
				if (depth > MAX_LINK_DESTINATION_PARENTHESES) {
					return null;
				}
			} else if (char === ')') {
				if (depth === 0) {
					break;
				}
				depth -= 1;
			}
			cursor += 1;
		}
	}
	const urlEnd = Math.min(cursor, limit);
	while (cursor < limit && WHITESPACE_RE.test(source[cursor]!)) {
		cursor += 1;
	}
	const quote = source[cursor];
	if (cursor > urlEnd && (quote === '"' || quote === "'")) {
		cursor += 1;
		while (cursor < limit && source[cursor] !== quote) {
			cursor += 1;
		}
		cursor += 1;
		while (cursor < limit && WHITESPACE_RE.test(source[cursor]!)) {
			cursor += 1;
		}
	}
	if (cursor >= limit || source[cursor] !== ')') {
		return null;
	}
	return {urlStart, urlEnd, close: cursor};
}

function trimBareUrl(source: string, start: number, length: number): number {
	let unclosed = 0;
	for (let index = start; index < start + length; index += 1) {
		if (source[index] === '(') {
			unclosed += 1;
		} else if (source[index] === ')') {
			unclosed -= 1;
		}
	}
	let trimmed = length;
	while (trimmed > 0) {
		const last = source[start + trimmed - 1]!;
		if (last === ')' && unclosed < 0) {
			unclosed += 1;
		} else if (!URL_TRAILING_PUNCTUATION_RE.test(last)) {
			break;
		}
		trimmed -= 1;
	}
	return trimmed;
}

function makeDelimiter(source: string, position: number, count: number, start: number, end: number): Delimiter {
	const char = source[position]!;
	const before = position > start ? source[position - 1]! : ' ';
	const after = position + count < end ? source[position + count]! : ' ';
	const beforeWhitespace = WHITESPACE_RE.test(before);
	const afterWhitespace = WHITESPACE_RE.test(after);
	const beforePunctuation = PUNCTUATION_RE.test(before);
	const afterPunctuation = PUNCTUATION_RE.test(after);
	const leftFlanking = !afterWhitespace && (!afterPunctuation || beforeWhitespace || beforePunctuation);
	const rightFlanking = !beforeWhitespace && (!beforePunctuation || afterWhitespace || afterPunctuation);
	const underscore = char === '_';
	return {
		char,
		order: 0,
		position,
		count,
		originalCount: count,
		canOpen: leftFlanking && (!underscore || !rightFlanking || beforePunctuation),
		canClose: rightFlanking && (!underscore || !leftFlanking || afterPunctuation),
		previous: null,
		next: null,
	};
}

function delimitersPair(opener: Delimiter, closer: Delimiter): boolean {
	if (opener.char !== closer.char || !opener.canOpen) {
		return false;
	}
	const sum = opener.originalCount + closer.originalCount;
	const eitherBothWays = opener.canClose || closer.canOpen;
	return !(eitherBothWays && sum % 3 === 0 && (opener.originalCount % 3 !== 0 || closer.originalCount % 3 !== 0));
}

function emphasisTag(char: string, used: number): string {
	if (char === '~') {
		return STRIKETHROUGH_TAG;
	}
	return used === 2 ? STRONG_TAG : EMPHASIS_TAG;
}

function unlinkDelimiter(delimiter: Delimiter): void {
	if (delimiter.previous !== null) {
		delimiter.previous.next = delimiter.next;
	}
	if (delimiter.next !== null) {
		delimiter.next.previous = delimiter.previous;
	}
}

// CommonMark's delimiter-stack algorithm; `bottoms` records, per kind of closer, how far back a
// search already failed so that unmatched closers do not rescan the whole list.
function matchDelimiters(delimiters: ReadonlyArray<Delimiter>, spans: Array<InlineSpan>): void {
	for (let index = 0; index < delimiters.length; index += 1) {
		const delimiter = delimiters[index]!;
		delimiter.order = index;
		delimiter.previous = index > 0 ? delimiters[index - 1]! : null;
		delimiter.next = index + 1 < delimiters.length ? delimiters[index + 1]! : null;
	}
	const bottoms = new Map<string, number>();
	let closer = delimiters.length > 0 ? delimiters[0]! : null;
	while (closer !== null) {
		if (!closer.canClose) {
			closer = closer.next;
			continue;
		}
		const key = `${closer.char}${closer.canOpen ? 'o' : 'c'}${closer.originalCount % 3}`;
		const knownBottom = bottoms.get(key);
		const bottom = knownBottom === undefined ? -1 : knownBottom;
		let opener = closer.previous;
		while (opener !== null && opener.order > bottom && !delimitersPair(opener, closer)) {
			opener = opener.previous;
		}
		if (opener === null || opener.order <= bottom) {
			bottoms.set(key, closer.previous === null ? -1 : closer.previous.order);
			const next: Delimiter | null = closer.next;
			if (!closer.canOpen) {
				unlinkDelimiter(closer);
			}
			closer = next;
			continue;
		}
		const used = opener.count >= 2 && closer.count >= 2 ? 2 : 1;
		spans.push({
			start: opener.position + opener.count - used,
			end: closer.position + used,
			tag: emphasisTag(closer.char, used),
		});
		opener.count -= used;
		closer.count -= used;
		closer.position += used;
		opener.next = closer;
		closer.previous = opener;
		if (opener.count === 0) {
			unlinkDelimiter(opener);
		}
		if (closer.count === 0) {
			const next: Delimiter | null = closer.next;
			unlinkDelimiter(closer);
			closer = next;
		}
	}
}

function collectInlineSpans(
	source: string,
	start: number,
	end: number,
	atoms: InlineAtoms,
	linkDepth: number,
	spans: Array<InlineSpan>,
): void {
	const delimiters: Array<Delimiter> = [];
	let cursor = start;
	while (cursor < end) {
		const char = source[cursor]!;
		if (char === '\\' && cursor + 1 < end && ESCAPABLE_RE.test(source[cursor + 1]!)) {
			cursor += 2;
			continue;
		}
		if (char === '`') {
			const codeEnd = atoms.codeEnds.get(cursor);
			if (codeEnd === undefined || codeEnd > end) {
				cursor += countRun(source, cursor, end);
				continue;
			}
			spans.push({start: cursor, end: codeEnd, tag: CODE_TAG});
			cursor = codeEnd;
			continue;
		}
		const autolinkEnd = char === '<' ? atoms.autolinkEnds.get(cursor) : undefined;
		if (autolinkEnd !== undefined && autolinkEnd <= end) {
			spans.push({start: cursor, end: autolinkEnd, tag: URL_TAG});
			cursor = autolinkEnd;
			continue;
		}
		const textEnd = char === '[' ? atoms.bracketEnds.get(cursor) : undefined;
		if (textEnd !== undefined && textEnd + 1 < end && source[textEnd + 1] === '(') {
			const destination = findLinkDestination(source, textEnd + 1, end, atoms);
			if (destination !== null) {
				if (textEnd > cursor + 1) {
					spans.push({start: cursor + 1, end: textEnd, tag: LINK_TEXT_TAG});
					if (linkDepth < MAX_LINK_DEPTH) {
						collectInlineSpans(source, cursor + 1, textEnd, atoms, linkDepth + 1, spans);
					}
				}
				if (destination.urlEnd > destination.urlStart) {
					spans.push({start: destination.urlStart, end: destination.urlEnd, tag: URL_TAG});
				}
				cursor = destination.close + 1;
				continue;
			}
		}
		if ((char === 'h' || char === 'H') && (cursor === start || !WORD_RE.test(source[cursor - 1]!))) {
			const length = trimBareUrl(source, cursor, matchStickyLength(BARE_URL_RE, source, cursor, end));
			if (length > 0) {
				spans.push({start: cursor, end: cursor + length, tag: URL_TAG});
				cursor += length;
				continue;
			}
		}
		if (char === '*' || char === '_' || char === '~') {
			const runLength = countRun(source, cursor, end);
			if (char !== '~' || runLength === 2) {
				delimiters.push(makeDelimiter(source, cursor, runLength, start, end));
			}
			cursor += runLength;
			continue;
		}
		cursor += 1;
	}
	matchDelimiters(delimiters, spans);
}

function findMarkdownInlineSpans(source: string): Array<InlineSpan> {
	const spans: Array<InlineSpan> = [];
	const atoms: InlineAtoms = {codeEnds: new Map(), autolinkEnds: new Map(), bracketEnds: new Map()};
	for (const segment of findSegments(source)) {
		scanAtoms(source, segment.start, segment.end, atoms);
		collectInlineSpans(source, segment.start, segment.end, atoms, 0, spans);
	}
	return spans.filter((span) => span.end > span.start).sort((a, b) => a.start - b.start || b.end - a.end);
}

export function addMarkdownInlineHighlights(source: string, highlightedHtml: string, maxLength: number): string {
	const spans = findMarkdownInlineSpans(source);
	if (spans.length === 0) {
		return highlightedHtml;
	}
	const active: Array<InlineSpan> = [];
	let output = '';
	let emitted = 0;
	let nextSpan = 0;
	let position = 0;
	const closeTo = (depth: number) => {
		while (emitted > depth) {
			emitted -= 1;
			output += `</${active[emitted]!.tag}>`;
		}
	};
	const closeEnded = () => {
		while (active.length > 0 && active[active.length - 1]!.end <= position) {
			closeTo(active.length - 1);
			active.pop();
		}
	};
	const openStarted = () => {
		closeEnded();
		while (nextSpan < spans.length && spans[nextSpan]!.start <= position) {
			const span = spans[nextSpan]!;
			const parent = active[active.length - 1];
			if (span.end > position && active.length < MAX_INLINE_DEPTH && (parent === undefined || span.end <= parent.end)) {
				active.push(span);
			}
			nextSpan += 1;
		}
		while (emitted < active.length) {
			output += `<${active[emitted]!.tag}>`;
			emitted += 1;
		}
	};
	for (const match of highlightedHtml.matchAll(HTML_TOKEN_RE)) {
		if (output.length > maxLength) {
			return highlightedHtml;
		}
		const token = match[0];
		if (token.length > 1 && token[0] === '<') {
			closeEnded();
			closeTo(0);
			output += token;
			continue;
		}
		const entity = token.length > 1 && token[0] === '&' ? HTML_ENTITIES[token.toLowerCase()] : undefined;
		if (entity !== undefined) {
			if (source[position] !== entity) {
				return highlightedHtml;
			}
			openStarted();
			output += token;
			position += 1;
			continue;
		}
		if (!source.startsWith(token, position)) {
			return highlightedHtml;
		}
		let offset = 0;
		while (offset < token.length) {
			openStarted();
			const parent = active[active.length - 1];
			const upcoming = spans[nextSpan];
			const length = Math.min(
				token.length - offset,
				parent === undefined ? Number.POSITIVE_INFINITY : parent.end - position,
				upcoming === undefined ? Number.POSITIVE_INFINITY : upcoming.start - position,
			);
			output += token.slice(offset, offset + length);
			offset += length;
			position += length;
		}
	}
	if (source.slice(position).trim() !== '') {
		return highlightedHtml;
	}
	closeEnded();
	closeTo(0);
	return output.length > maxLength ? highlightedHtml : output;
}
