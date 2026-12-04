// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The instance font rules (spec section 5.3), checked by reading the sfnt table directory and three small
 * tables (`maxp`, `OS/2`, `name`). It never parses outlines and never throws on bad bytes: every
 * read is bounds-checked against the file or the table it belongs to.
 */

import {FONT_MAX_BYTES} from '@fluxer/constants/src/CosmeticsConstants';
import type {ValidationErrorCode} from '@fluxer/constants/src/ValidationErrorCodes';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';

/**
 * The validator's reasons: every `FONT_*` code but the licence one, which the route checks, and the sanitiser one,
 * which `FontSanitizer` decides.
 */
export type FontReasonCode = Exclude<
	Extract<ValidationErrorCode, `FONT_${string}`>,
	'FONT_LICENCE_REQUIRED' | 'FONT_SANITIZER_REJECTED'
>;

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
	const families = readFamilies(bytes.subarray(nameTable.offset, nameTable.offset + nameTable.length));
	if (families === null) return refuse(C.FONT_BAD_FAMILY);
	// The client matches a face on any of its families, so every one is held to the rules.
	const normalised = families.all.map(normaliseFamily);
	if (normalised.some((family) => RESERVED_FAMILIES.has(family))) return refuse(C.FONT_RESERVED_FAMILY);
	const existing = new Set(existingFamilies.map(normaliseFamily));
	if (normalised.some((family) => existing.has(family))) return refuse(C.FONT_DUPLICATE_FAMILY);
	if (!hasPostScriptName(bytes.subarray(nameTable.offset, nameTable.offset + nameTable.length))) {
		return refuse(C.FONT_MISSING_POSTSCRIPT_NAME);
	}
	return {ok: true, family: families.primary, format, numGlyphs};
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
	/** The string's bytes, already checked to lie inside the table. */
	raw: Buffer;
}

interface Families {
	/** The family fontdb lists first, which the client queries by. */
	primary: string;
	/** Every family fontdb can register for the face (and a few Macintosh ones it may not). */
	all: Array<string>;
}

const LANGUAGE_ENGLISH_US = 0x409;

/** Platform 0, and Windows Symbol and Unicode BMP: what ttf-parser calls a Unicode name. */
function isUnicode(record: NameRecord): boolean {
	return record.platformID === 0 || (record.platformID === 3 && (record.encodingID === 0 || record.encodingID === 1));
}

function isMacRoman(record: NameRecord): boolean {
	return record.platformID === 1 && record.encodingID === 0;
}

/** ttf-parser's `Language::English_UnitedStates`: Windows 0x409, or Macintosh Roman language 0. */
function isEnglishUs(record: NameRecord): boolean {
	return (
		(record.platformID === 3 && record.languageID === LANGUAGE_ENGLISH_US) ||
		(isMacRoman(record) && record.languageID === 0)
	);
}

/**
 * The records as ttf-parser 0.25 reads them: version 0 or 1 (records after the language tags),
 * string storage at the string offset or, when that points into the records, right after them.
 * Any record it cannot read (an unknown platform, a string outside the storage) ends its
 * iteration and hides the records after it, so such a table is refused (`null`) here.
 */
function readNameRecords(name: Buffer): Array<NameRecord> | null {
	if (name.length < 6) return null;
	const version = name.readUInt16BE(0);
	const count = name.readUInt16BE(2);
	const stringOffset = name.readUInt16BE(4);
	let recordsStart: number;
	if (version === 0) recordsStart = 6;
	else if (version === 1) {
		if (name.length < 8) return null;
		recordsStart = 8 + name.readUInt16BE(6) * 4;
	} else return null;
	const recordsEnd = recordsStart + count * 12;
	if (recordsEnd > name.length) return null;
	const storage = Math.max(stringOffset, recordsEnd);
	if (storage > name.length) return null;
	const records: Array<NameRecord> = [];
	for (let i = 0; i < count; i++) {
		const at = recordsStart + i * 12;
		const platformID = name.readUInt16BE(at);
		if (platformID > 4) return null;
		const length = name.readUInt16BE(at + 8);
		const start = storage + name.readUInt16BE(at + 10);
		if (start + length > name.length) return null;
		records.push({
			platformID,
			encodingID: name.readUInt16BE(at + 2),
			languageID: name.readUInt16BE(at + 4),
			nameID: name.readUInt16BE(at + 6),
			raw: name.subarray(start, start + length),
		});
	}
	return records;
}

/**
 * The family names, chosen as fontdb 0.23 chooses them (`parse_names`/`collect_families`): name
 * id 16 if any record of it is in an encoding fontdb reads, else id 1. fontdb registers every
 * Unicode record of that id, plus the first Macintosh Roman one when no Unicode record is English
 * (US), and lists the English (US) one first. Every Unicode and Macintosh Roman record of the id
 * must decode strictly and pass the printable/length rule, or this returns `null`.
 */
function readFamilies(name: Buffer): Families | null {
	const records = readNameRecords(name);
	if (records === null) return null;
	const readable = records.filter((record) => isUnicode(record) || isMacRoman(record));
	const nameID = readable.some((record) => record.nameID === 16) ? 16 : 1;
	const chosen = readable.filter((record) => record.nameID === nameID);
	if (chosen.length === 0) return null;

	const decoded: Array<{record: NameRecord; family: string}> = [];
	for (const record of chosen) {
		const family = isMacRoman(record) ? decodeMacRoman(record.raw) : decodeUtf16be(record.raw);
		if (family === null || !isPrintableFamily(family)) return null;
		decoded.push({record, family});
	}

	const registered = decoded.filter((entry) => isUnicode(entry.record));
	if (!registered.some((entry) => isEnglishUs(entry.record))) {
		const mac = decoded.find((entry) => isMacRoman(entry.record));
		if (mac) registered.push(mac);
	}
	const primary = registered.find((entry) => isEnglishUs(entry.record)) ?? registered[0];
	if (!primary) return null;
	return {primary: primary.family, all: decoded.map((entry) => entry.family)};
}

/**
 * Whether fontdb 0.23 finds the face's PostScript name (`parse_names`): the first name id 6 record in a
 * Unicode or Macintosh Roman encoding must decode, or fontdb drops the face as unnamed. Macintosh Roman
 * always decodes; UTF-16 is read strictly (an odd length is refused here, which fontdb would truncate).
 */
function hasPostScriptName(name: Buffer): boolean {
	const records = readNameRecords(name);
	const first = records?.find((record) => record.nameID === 6 && (isUnicode(record) || isMacRoman(record)));
	if (!first) return false;
	return isMacRoman(first) || decodeUtf16be(first.raw) !== null;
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
