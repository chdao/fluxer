// SPDX-License-Identifier: AGPL-3.0-or-later

// The arborium Markdown grammar only covers block structure (headings, lists, fences), so inline
// Markdown comes back untagged. This adds the inline tags on top of the highlighted HTML.

const STRONG_TAG = 'a-st';
const EMPHASIS_TAG = 'a-em';
const STRIKETHROUGH_TAG = 'a-tx';
const CODE_TAG = 'a-co';
const LINK_TEXT_TAG = 'a-tr';
const URL_TAG = 'a-tu';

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
const AUTOLINK_RE = /^<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>/i;
const BARE_URL_RE = /^https?:\/\/[^\s<>]+/i;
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

interface Delimiter {
	char: string;
	position: number;
	count: number;
	originalCount: number;
	canOpen: boolean;
	canClose: boolean;
}

function findSegments(source: string): Array<{start: number; end: number}> {
	const segments: Array<{start: number; end: number}> = [];
	let segmentStart = -1;
	let segmentEnd = -1;
	let fence: {char: string; length: number} | null = null;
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
		const line = source.slice(lineStart, lineEnd);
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
		} else if (fenceMatch !== null && (fenceMatch[1]![0] !== '`' || !fenceMatch[2]!.includes('`'))) {
			flush();
			fence = {char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length};
		} else if (line.trim() === '') {
			flush();
		} else {
			if (SEGMENT_START_RE.test(line)) {
				flush();
			}
			if (segmentStart === -1) {
				segmentStart = lineStart;
			}
			segmentEnd = lineEnd;
			if (HEADING_RE.test(line)) {
				flush();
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

function findCodeSpanEnd(source: string, start: number, end: number, runLength: number): number {
	let cursor = start + runLength;
	while (cursor < end) {
		if (source[cursor] !== '`') {
			cursor += 1;
			continue;
		}
		const length = countRun(source, cursor, end);
		if (length === runLength) {
			return cursor + length;
		}
		cursor += length;
	}
	return -1;
}

function findLinkTextEnd(source: string, start: number, end: number): number {
	let depth = 0;
	let cursor = start;
	while (cursor < end) {
		const char = source[cursor]!;
		if (char === '\\') {
			cursor += 2;
			continue;
		}
		if (char === '`') {
			const runLength = countRun(source, cursor, end);
			const codeEnd = findCodeSpanEnd(source, cursor, end, runLength);
			cursor = codeEnd === -1 ? cursor + runLength : codeEnd;
			continue;
		}
		if (char === '[') {
			depth += 1;
		} else if (char === ']') {
			depth -= 1;
			if (depth === 0) {
				return cursor;
			}
		}
		cursor += 1;
	}
	return -1;
}

function findLinkDestination(
	source: string,
	open: number,
	end: number,
): {urlStart: number; urlEnd: number; close: number} | null {
	let cursor = open + 1;
	while (cursor < end && (source[cursor] === ' ' || source[cursor] === '\t')) {
		cursor += 1;
	}
	const urlStart = cursor;
	let urlEnd = -1;
	if (source[cursor] === '<') {
		const closing = source.indexOf('>', cursor);
		if (closing === -1 || closing >= end || source.slice(cursor, closing).includes('\n')) {
			return null;
		}
		cursor = closing + 1;
		urlEnd = cursor;
	} else {
		let depth = 0;
		while (cursor < end) {
			const char = source[cursor]!;
			if (char === '\\') {
				cursor += 2;
				continue;
			}
			if (WHITESPACE_RE.test(char)) {
				break;
			}
			if (char === '(') {
				depth += 1;
			} else if (char === ')') {
				if (depth === 0) {
					break;
				}
				depth -= 1;
			}
			cursor += 1;
		}
		urlEnd = Math.min(cursor, end);
	}
	while (cursor < end && WHITESPACE_RE.test(source[cursor]!)) {
		cursor += 1;
	}
	const quote = source[cursor];
	if (cursor > urlEnd && (quote === '"' || quote === "'")) {
		const closing = source.indexOf(quote, cursor + 1);
		if (closing === -1 || closing >= end) {
			return null;
		}
		cursor = closing + 1;
		while (cursor < end && WHITESPACE_RE.test(source[cursor]!)) {
			cursor += 1;
		}
	}
	if (cursor >= end || source[cursor] !== ')') {
		return null;
	}
	return {urlStart, urlEnd, close: cursor};
}

function trimBareUrl(url: string): number {
	let length = url.length;
	while (length > 0) {
		const last = url[length - 1]!;
		if (URL_TRAILING_PUNCTUATION_RE.test(last)) {
			length -= 1;
			continue;
		}
		if (last === ')') {
			const body = url.slice(0, length);
			if (body.split(')').length > body.split('(').length) {
				length -= 1;
				continue;
			}
		}
		break;
	}
	return length;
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
		position,
		count,
		originalCount: count,
		canOpen: leftFlanking && (!underscore || !rightFlanking || beforePunctuation),
		canClose: rightFlanking && (!underscore || !leftFlanking || afterPunctuation),
	};
}

function delimitersPair(opener: Delimiter, closer: Delimiter): boolean {
	if (opener.char !== closer.char || !opener.canOpen) {
		return false;
	}
	if (closer.char === '~') {
		return opener.count === 2 && closer.count === 2;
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

function matchDelimiters(delimiters: Array<Delimiter>, spans: Array<InlineSpan>): void {
	let closerIndex = 0;
	while (closerIndex < delimiters.length) {
		const closer = delimiters[closerIndex]!;
		if (!closer.canClose) {
			closerIndex += 1;
			continue;
		}
		let openerIndex = closerIndex - 1;
		while (openerIndex >= 0 && !delimitersPair(delimiters[openerIndex]!, closer)) {
			openerIndex -= 1;
		}
		if (openerIndex < 0) {
			closerIndex += 1;
			continue;
		}
		const opener = delimiters[openerIndex]!;
		const used = opener.count >= 2 && closer.count >= 2 ? 2 : 1;
		spans.push({
			start: opener.position + opener.count - used,
			end: closer.position + used,
			tag: emphasisTag(closer.char, used),
		});
		opener.count -= used;
		closer.count -= used;
		closer.position += used;
		delimiters.splice(openerIndex + 1, closerIndex - openerIndex - 1);
		closerIndex = openerIndex + 1;
		if (opener.count === 0) {
			delimiters.splice(openerIndex, 1);
			closerIndex -= 1;
		}
		if (closer.count === 0) {
			delimiters.splice(closerIndex, 1);
		}
	}
}

function collectInlineSpans(source: string, start: number, end: number, spans: Array<InlineSpan>): void {
	const delimiters: Array<Delimiter> = [];
	let cursor = start;
	while (cursor < end) {
		const char = source[cursor]!;
		if (char === '\\' && cursor + 1 < end && ESCAPABLE_RE.test(source[cursor + 1]!)) {
			cursor += 2;
			continue;
		}
		if (char === '`') {
			const runLength = countRun(source, cursor, end);
			const codeEnd = findCodeSpanEnd(source, cursor, end, runLength);
			if (codeEnd === -1) {
				cursor += runLength;
				continue;
			}
			spans.push({start: cursor, end: codeEnd, tag: CODE_TAG});
			cursor = codeEnd;
			continue;
		}
		if (char === '<') {
			const autolink = AUTOLINK_RE.exec(source.slice(cursor, end));
			if (autolink !== null) {
				spans.push({start: cursor, end: cursor + autolink[0].length, tag: URL_TAG});
				cursor += autolink[0].length;
				continue;
			}
		}
		if (char === '[') {
			const textEnd = findLinkTextEnd(source, cursor, end);
			const destination =
				textEnd !== -1 && source[textEnd + 1] === '(' ? findLinkDestination(source, textEnd + 1, end) : null;
			if (destination !== null) {
				if (textEnd > cursor + 1) {
					spans.push({start: cursor + 1, end: textEnd, tag: LINK_TEXT_TAG});
					collectInlineSpans(source, cursor + 1, textEnd, spans);
				}
				if (destination.urlEnd > destination.urlStart) {
					spans.push({start: destination.urlStart, end: destination.urlEnd, tag: URL_TAG});
				}
				cursor = destination.close + 1;
				continue;
			}
		}
		if ((char === 'h' || char === 'H') && (cursor === start || !WORD_RE.test(source[cursor - 1]!))) {
			const url = BARE_URL_RE.exec(source.slice(cursor, end));
			const length = url === null ? 0 : trimBareUrl(url[0]);
			if (length > 0) {
				spans.push({start: cursor, end: cursor + length, tag: URL_TAG});
				cursor += length;
				continue;
			}
		}
		if (char === '*' || char === '_' || char === '~') {
			const runLength = countRun(source, cursor, end);
			delimiters.push(makeDelimiter(source, cursor, runLength, start, end));
			cursor += runLength;
			continue;
		}
		cursor += 1;
	}
	matchDelimiters(delimiters, spans);
}

function findMarkdownInlineSpans(source: string): Array<InlineSpan> {
	const spans: Array<InlineSpan> = [];
	for (const segment of findSegments(source)) {
		collectInlineSpans(source, segment.start, segment.end, spans);
	}
	return spans.filter((span) => span.end > span.start).sort((a, b) => a.start - b.start || b.end - a.end);
}

export function addMarkdownInlineHighlights(source: string, highlightedHtml: string): string {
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
			if (span.end > position && (parent === undefined || span.end <= parent.end)) {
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
	return output;
}
