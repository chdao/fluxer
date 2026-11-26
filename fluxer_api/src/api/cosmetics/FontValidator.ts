// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The instance font rules (spec §5.3), checked by reading the sfnt table directory and three small
 * tables (`maxp`, `OS/2`, `name`). It never parses outlines and never throws on bad bytes: every
 * read is bounds-checked against the file or the table it belongs to.
 */

import {FONT_MAX_BYTES} from '@fluxer/constants/src/CosmeticsConstants';
import type {ValidationErrorCode} from '@fluxer/constants/src/ValidationErrorCodes';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';

/** The validator's reasons: every `FONT_*` code but the licence one, which the route checks. */
export type FontReasonCode = Exclude<Extract<ValidationErrorCode, `FONT_${string}`>, 'FONT_LICENCE_REQUIRED'>;

export type FontValidation =
	| {ok: true; family: string; format: 'ttf' | 'otf'; numGlyphs: number}
	| {ok: false; reason: FontReasonCode};

const MAGIC_TRUETYPE = 0x00010000;
const MAGIC_CFF = 0x4f54544f; // 'OTTO'
const HEADER_SIZE = 12;
const RECORD_SIZE = 16;
const MIN_TABLES = 6;
const MAX_TABLES = 48;
const MAX_GLYPHS = 20_000;
const MAX_FAMILY_CHARS = 64;
const FS_TYPE_RESTRICTED = 0x0002;

const REQUIRED_TABLES = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post', 'OS/2'];
const REQUIRED_TRUETYPE = ['glyf', 'loca'];
const REQUIRED_CFF = ['CFF '];
const FORBIDDEN_TABLES = new Set([
	// Variable fonts.
	'fvar',
	'gvar',
	'avar',
	'HVAR',
	'VVAR',
	'MVAR',
	'CFF2',
	'STAT',
	// Colour and bitmap glyphs.
	'COLR',
	'CPAL',
	'SVG ',
	'sbix',
	'CBDT',
	'CBLC',
	'EBDT',
	'EBLC',
	// Graphite.
	'Silf',
	'Glat',
	'Gloc',
	'Feat',
]);
const RESERVED_FAMILIES = new Set(['fluxer sans', 'fluxer mono']);

/** Control, format, surrogate, private-use, unassigned and line/paragraph separator characters. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;

interface Table {
	offset: number;
	length: number;
}

function refuse(reason: FontReasonCode): FontValidation {
	return {ok: false, reason};
}

/** Folds case, compatibility forms and runs of whitespace, for family comparisons. */
export function normaliseFamily(family: string): string {
	return family.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function validateFont(bytes: Buffer, existingFamilies: ReadonlyArray<string>): FontValidation {
	const C = ValidationErrorCodes;
	if (bytes.length > FONT_MAX_BYTES) return refuse(C.FONT_TOO_LARGE);
	if (bytes.length < 4) return refuse(C.FONT_BAD_MAGIC);
	const magic = bytes.readUInt32BE(0);
	let format: 'ttf' | 'otf';
	if (magic === MAGIC_TRUETYPE) format = 'ttf';
	else if (magic === MAGIC_CFF) format = 'otf';
	else return refuse(C.FONT_BAD_MAGIC);
	if (bytes.length < HEADER_SIZE) return refuse(C.FONT_TABLE_BOUNDS);

	const numTables = bytes.readUInt16BE(4);
	if (numTables < MIN_TABLES || numTables > MAX_TABLES) return refuse(C.FONT_TABLE_COUNT);
	const directoryEnd = HEADER_SIZE + numTables * RECORD_SIZE;
	if (directoryEnd > bytes.length) return refuse(C.FONT_TABLE_BOUNDS);

	const tables = new Map<string, Table>();
	let duplicateTag = false;
	for (let i = 0; i < numTables; i++) {
		const at = HEADER_SIZE + i * RECORD_SIZE;
		const tag = bytes.toString('latin1', at, at + 4);
		const offset = bytes.readUInt32BE(at + 8);
		const length = bytes.readUInt32BE(at + 12);
		// Numbers are exact up to 2^53, so two uint32s never overflow here.
		if (offset + length > bytes.length) return refuse(C.FONT_TABLE_BOUNDS);
		if (tables.has(tag)) duplicateTag = true;
		else tables.set(tag, {offset, length});
	}
	if (duplicateTag) return refuse(C.FONT_TABLE_OVERLAP);
	if (overlaps([...tables.values()], directoryEnd)) return refuse(C.FONT_TABLE_OVERLAP);

	for (const tag of tables.keys()) {
		if (FORBIDDEN_TABLES.has(tag)) return refuse(C.FONT_FORBIDDEN_TABLE);
	}
	const required = [...REQUIRED_TABLES, ...(format === 'ttf' ? REQUIRED_TRUETYPE : REQUIRED_CFF)];
	for (const tag of required) {
		if (!tables.has(tag)) return refuse(C.FONT_MISSING_TABLE);
	}

	const maxp = tables.get('maxp')!;
	if (maxp.length < 6) return refuse(C.FONT_TABLE_BOUNDS);
	const numGlyphs = bytes.readUInt16BE(maxp.offset + 4);
	if (numGlyphs > MAX_GLYPHS) return refuse(C.FONT_TOO_MANY_GLYPHS);

	const os2 = tables.get('OS/2')!;
	if (os2.length < 10) return refuse(C.FONT_TABLE_BOUNDS);
	if (bytes.readUInt16BE(os2.offset + 8) & FS_TYPE_RESTRICTED) return refuse(C.FONT_EMBEDDING_RESTRICTED);

	const nameTable = tables.get('name')!;
	const family = readFamily(bytes.subarray(nameTable.offset, nameTable.offset + nameTable.length));
	if (family === null) return refuse(C.FONT_BAD_FAMILY);
	const normalised = normaliseFamily(family);
	if (RESERVED_FAMILIES.has(normalised)) return refuse(C.FONT_RESERVED_FAMILY);
	if (existingFamilies.some((existing) => normaliseFamily(existing) === normalised)) {
		return refuse(C.FONT_DUPLICATE_FAMILY);
	}
	return {ok: true, family, format, numGlyphs};
}

/** True when two non-empty tables share a byte, or one starts inside the header or directory. */
function overlaps(tables: Array<Table>, directoryEnd: number): boolean {
	const sorted = tables.filter((table) => table.length > 0).sort((a, b) => a.offset - b.offset);
	let end = directoryEnd;
	for (const table of sorted) {
		if (table.offset < end) return true;
		end = table.offset + table.length;
	}
	return false;
}

interface NameRecord {
	platformID: number;
	encodingID: number;
	languageID: number;
	nameID: number;
	length: number;
	offset: number;
}

/**
 * The family name: name id 16 if any record has it, else id 1. Among records with that id, a
 * Windows English one wins, then any Windows one, then Unicode, then Macintosh Roman. Returns
 * `null` when there is none, it cannot be decoded, or it breaks the printable/length rule.
 */
function readFamily(name: Buffer): string | null {
	if (name.length < 6) return null;
	const count = name.readUInt16BE(2);
	const stringOffset = name.readUInt16BE(4);
	const records: Array<NameRecord> = [];
	for (let i = 0; i < count; i++) {
		const at = 6 + i * 12;
		if (at + 12 > name.length) break;
		records.push({
			platformID: name.readUInt16BE(at),
			encodingID: name.readUInt16BE(at + 2),
			languageID: name.readUInt16BE(at + 4),
			nameID: name.readUInt16BE(at + 6),
			length: name.readUInt16BE(at + 8),
			offset: name.readUInt16BE(at + 10),
		});
	}
	for (const nameID of [16, 1]) {
		const candidates = records.filter((record) => record.nameID === nameID && rank(record) < Infinity);
		if (candidates.length === 0) continue;
		candidates.sort((a, b) => rank(a) - rank(b));
		const best = candidates[0]!;
		const start = stringOffset + best.offset;
		if (start + best.length > name.length) return null;
		const raw = name.subarray(start, start + best.length);
		const family = best.platformID === 1 ? decodeMacRoman(raw) : decodeUtf16be(raw);
		return family !== null && isPrintableFamily(family) ? family : null;
	}
	return null;
}

/** Lower is better; `Infinity` marks encodings the validator does not read. */
function rank(record: NameRecord): number {
	if (record.platformID === 3 && (record.encodingID === 1 || record.encodingID === 10)) {
		return record.languageID === 0x409 ? 0 : 1;
	}
	if (record.platformID === 0) return 2;
	if (record.platformID === 1 && record.encodingID === 0) return record.languageID === 0 ? 3 : 4;
	return Infinity;
}

/** Strict UTF-16BE: an odd length or an unpaired surrogate is `null`. */
function decodeUtf16be(raw: Buffer): string | null {
	if (raw.length % 2 !== 0) return null;
	let out = '';
	for (let i = 0; i < raw.length; i += 2) {
		const unit = raw.readUInt16BE(i);
		if (unit >= 0xd800 && unit <= 0xdbff) {
			if (i + 4 > raw.length) return null;
			const low = raw.readUInt16BE(i + 2);
			if (low < 0xdc00 || low > 0xdfff) return null;
			out += String.fromCharCode(unit, low);
			i += 2;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) {
			return null;
		} else {
			out += String.fromCharCode(unit);
		}
	}
	return out;
}

/** Macintosh Roman; only its ASCII half is decoded, anything else is refused. */
function decodeMacRoman(raw: Buffer): string | null {
	for (const byte of raw) {
		if (byte >= 0x80) return null;
	}
	return raw.toString('latin1');
}

function isPrintableFamily(family: string): boolean {
	if (family.trim() !== family || family.length === 0) return false;
	if ([...family].length > MAX_FAMILY_CHARS) return false;
	return !UNPRINTABLE.test(family);
}
