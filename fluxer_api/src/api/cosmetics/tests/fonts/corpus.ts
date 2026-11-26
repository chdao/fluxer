// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Test-only sfnt helpers and the seeded malformed-font corpus for `FontValidator`.
 *
 * Every malformed font the tests use is made here from `valid.ttf` and `valid.otf`; nothing
 * malformed is checked in. `readSfnt` trusts its input: it is only ever given the two fixtures or
 * fonts `writeSfnt` built.
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {FontReasonCode} from '@app/api/cosmetics/FontValidator';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

export type FixtureName = 'valid.ttf' | 'valid.otf';

export function loadFixture(name: FixtureName): Buffer {
	return fs.readFileSync(path.join(THIS_DIR, name));
}

export interface SfntTable {
	tag: string;
	data: Buffer;
}

export interface Sfnt {
	sfntVersion: number;
	tables: Array<SfntTable>;
}

export interface DirectoryRecord {
	tag: string;
	offset: number;
	length: number;
}

const HEADER_SIZE = 12;
const RECORD_SIZE = 16;

export function readDirectory(bytes: Buffer): Array<DirectoryRecord> {
	const numTables = bytes.readUInt16BE(4);
	const records: Array<DirectoryRecord> = [];
	for (let i = 0; i < numTables; i++) {
		const at = HEADER_SIZE + i * RECORD_SIZE;
		records.push({
			tag: bytes.toString('latin1', at, at + 4),
			offset: bytes.readUInt32BE(at + 8),
			length: bytes.readUInt32BE(at + 12),
		});
	}
	return records;
}

export function readSfnt(bytes: Buffer): Sfnt {
	return {
		sfntVersion: bytes.readUInt32BE(0),
		tables: readDirectory(bytes).map((record) => ({
			tag: record.tag,
			data: Buffer.from(bytes.subarray(record.offset, record.offset + record.length)),
		})),
	};
}

/** Lays the tables out after the directory, each 4-byte aligned, in the order given. */
export function writeSfnt(font: Sfnt): Buffer {
	const numTables = font.tables.length;
	const directoryEnd = HEADER_SIZE + numTables * RECORD_SIZE;
	let size = directoryEnd;
	const offsets: Array<number> = [];
	for (const table of font.tables) {
		offsets.push(size);
		size += (table.data.length + 3) & ~3;
	}
	const out = Buffer.alloc(size);
	out.writeUInt32BE(font.sfntVersion >>> 0, 0);
	out.writeUInt16BE(numTables, 4);
	let entrySelector = 0;
	while (2 ** (entrySelector + 1) <= numTables) entrySelector++;
	const searchRange = 2 ** entrySelector * RECORD_SIZE;
	out.writeUInt16BE(searchRange & 0xffff, 6);
	out.writeUInt16BE(entrySelector, 8);
	out.writeUInt16BE((numTables * RECORD_SIZE - searchRange) & 0xffff, 10);
	font.tables.forEach((table, i) => {
		const at = HEADER_SIZE + i * RECORD_SIZE;
		out.write(table.tag.padEnd(4, ' ').slice(0, 4), at, 'latin1');
		out.writeUInt32BE(0, at + 4);
		out.writeUInt32BE(offsets[i]!, at + 8);
		out.writeUInt32BE(table.data.length, at + 12);
		table.data.copy(out, offsets[i]!);
	});
	return out;
}

/** Rebuilds `bytes` with its table list changed by `edit`. */
export function editTables(bytes: Buffer, edit: (tables: Array<SfntTable>) => Array<SfntTable>): Buffer {
	const font = readSfnt(bytes);
	return writeSfnt({sfntVersion: font.sfntVersion, tables: edit(font.tables)});
}

export function withoutTable(bytes: Buffer, tag: string): Buffer {
	return editTables(bytes, (tables) => tables.filter((table) => table.tag !== tag));
}

export function withExtraTable(bytes: Buffer, tag: string, data: Buffer = Buffer.alloc(16)): Buffer {
	return editTables(bytes, (tables) => [...tables, {tag, data}]);
}

export function withTableReplaced(bytes: Buffer, tag: string, data: Buffer): Buffer {
	return editTables(bytes, (tables) => tables.map((table) => (table.tag === tag ? {tag, data} : table)));
}

/** Copies the table `tag`, lets `patch` change the copy in place, and rebuilds the font. */
export function withTablePatched(bytes: Buffer, tag: string, patch: (data: Buffer) => void): Buffer {
	return editTables(bytes, (tables) =>
		tables.map((table) => {
			if (table.tag !== tag) return table;
			const data = Buffer.from(table.data);
			patch(data);
			return {tag, data};
		}),
	);
}

export function withNumGlyphs(bytes: Buffer, numGlyphs: number): Buffer {
	return withTablePatched(bytes, 'maxp', (data) => data.writeUInt16BE(numGlyphs, 4));
}

export function withFsType(bytes: Buffer, fsType: number): Buffer {
	return withTablePatched(bytes, 'OS/2', (data) => data.writeUInt16BE(fsType, 8));
}

/** `count` filler tables with unused tags, so a font reaches a given table count. */
export function fillerTables(count: number): Array<SfntTable> {
	return Array.from({length: count}, (_, i) => ({tag: `z${String(i).padStart(3, '0')}`, data: Buffer.alloc(4)}));
}

export interface NameRecordInput {
	platformID: number;
	encodingID: number;
	languageID: number;
	nameID: number;
	value: string;
}

/** The PostScript name `buildNameTable` puts first when the records name none (fontdb needs one). */
export const TEST_POSTSCRIPT_NAME = 'TestFont-Regular';

/**
 * A format-0 `name` table. Platforms 0 and 3 are UTF-16BE; platform 1 is single-byte. Unless the records
 * carry a name id 6 or `postScriptName` is false, a Windows PostScript name record goes first, since a
 * face without one is refused (fontdb does not load it).
 */
export function buildNameTable(
	input: ReadonlyArray<NameRecordInput>,
	options: {postScriptName?: boolean} = {},
): Buffer {
	const addPostScript = options.postScriptName !== false && !input.some((record) => record.nameID === 6);
	const records = addPostScript ? [winName(6, TEST_POSTSCRIPT_NAME), ...input] : input;
	const strings = records.map((record) => {
		if (record.platformID === 1) return Buffer.from(record.value, 'latin1');
		const le = Buffer.from(record.value, 'utf16le');
		return le.swap16();
	});
	const stringOffset = 6 + records.length * 12;
	const total = stringOffset + strings.reduce((sum, s) => sum + s.length, 0);
	const out = Buffer.alloc(total);
	out.writeUInt16BE(0, 0);
	out.writeUInt16BE(records.length, 2);
	out.writeUInt16BE(stringOffset, 4);
	let cursor = 0;
	records.forEach((record, i) => {
		const at = 6 + i * 12;
		out.writeUInt16BE(record.platformID, at);
		out.writeUInt16BE(record.encodingID, at + 2);
		out.writeUInt16BE(record.languageID, at + 4);
		out.writeUInt16BE(record.nameID, at + 6);
		out.writeUInt16BE(strings[i]!.length, at + 8);
		out.writeUInt16BE(cursor, at + 10);
		strings[i]!.copy(out, stringOffset + cursor);
		cursor += strings[i]!.length;
	});
	return out;
}

/** A Windows English name record. */
export function winName(nameID: number, value: string): NameRecordInput {
	return {platformID: 3, encodingID: 1, languageID: 0x409, nameID, value};
}

export function withFamily(bytes: Buffer, family: string): Buffer {
	return withTableReplaced(bytes, 'name', buildNameTable([winName(1, family), winName(2, 'Regular')]));
}

export const REQUIRED_TABLES = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post', 'OS/2'] as const;

export const FORBIDDEN_TABLES = [
	'fvar',
	'gvar',
	'avar',
	'HVAR',
	'VVAR',
	'MVAR',
	'CFF2',
	'STAT',
	'COLR',
	'CPAL',
	'SVG ',
	'sbix',
	'CBDT',
	'CBLC',
	'EBDT',
	'EBLC',
	'Silf',
	'Glat',
	'Gloc',
	'Feat',
] as const;

/** What the validator must answer for a mutant: a reason, acceptance, or only "some result". */
export type Expectation = FontReasonCode | 'ok' | 'any';

export interface Mutant {
	label: string;
	bytes: Buffer;
	expect: Expectation;
}

/** mulberry32: small, seeded, good enough for picking mutations. */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const C = ValidationErrorCodes;

function structuralMutants(name: FixtureName, base: Buffer): Array<Mutant> {
	const mutants: Array<Mutant> = [];
	const records = readDirectory(base);
	const directoryEnd = HEADER_SIZE + records.length * RECORD_SIZE;

	// Truncation at every table boundary, every directory record boundary and inside the header.
	const cuts = new Set<number>([0, 1, 2, 3, 4, 6, 8, 10, 11, directoryEnd - 1]);
	for (let i = 0; i <= records.length; i++) cuts.add(HEADER_SIZE + i * RECORD_SIZE);
	for (const record of records) {
		cuts.add(record.offset);
		cuts.add(record.offset + record.length);
		if (record.length > 0) cuts.add(record.offset + record.length - 1);
	}
	for (const cut of [...cuts].sort((a, b) => a - b)) {
		if (cut >= base.length) continue;
		let expect: Expectation;
		if (cut < 4) expect = C.FONT_BAD_MAGIC;
		else if (cut < directoryEnd) expect = C.FONT_TABLE_BOUNDS;
		else if (records.some((record) => record.offset + record.length > cut)) expect = C.FONT_TABLE_BOUNDS;
		else expect = 'ok';
		mutants.push({label: `${name} truncated at ${cut}`, bytes: Buffer.from(base.subarray(0, cut)), expect});
	}

	// Offsets and lengths set to 0xFFFFFFFF.
	records.forEach((record, i) => {
		for (const field of [8, 12] as const) {
			const bytes = Buffer.from(base);
			bytes.writeUInt32BE(0xffffffff, HEADER_SIZE + i * RECORD_SIZE + field);
			mutants.push({
				label: `${name} ${record.tag} ${field === 8 ? 'offset' : 'length'} = 0xFFFFFFFF`,
				bytes,
				expect: C.FONT_TABLE_BOUNDS,
			});
		}
	});

	// Table counts set to 0 and 65,535.
	for (const count of [0, 65_535]) {
		const bytes = Buffer.from(base);
		bytes.writeUInt16BE(count, 4);
		mutants.push({label: `${name} numTables = ${count}`, bytes, expect: C.FONT_TABLE_COUNT});
	}

	// Duplicated tags: record i takes record j's tag.
	for (let i = 0; i < records.length; i++) {
		for (let j = 0; j < records.length; j++) {
			if (i === j) continue;
			const bytes = Buffer.from(base);
			bytes.write(records[j]!.tag, HEADER_SIZE + i * RECORD_SIZE, 'latin1');
			mutants.push({
				label: `${name} ${records[i]!.tag} renamed to ${records[j]!.tag}`,
				bytes,
				expect: C.FONT_TABLE_OVERLAP,
			});
		}
	}
	return mutants;
}

function randomMutant(name: FixtureName, base: Buffer, random: () => number, n: number): Mutant {
	const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!;
	const records = readDirectory(base);
	const directoryEnd = HEADER_SIZE + records.length * RECORD_SIZE;
	const kind = Math.floor(random() * 6);
	switch (kind) {
		case 0: {
			const tag = pick(records).tag;
			const required = (REQUIRED_TABLES as ReadonlyArray<string>).includes(tag);
			const outline = name === 'valid.ttf' ? ['glyf', 'loca'] : ['CFF '];
			const expect: Expectation = required || outline.includes(tag) ? C.FONT_MISSING_TABLE : 'ok';
			return {label: `${name} #${n} without ${tag}`, bytes: withoutTable(base, tag), expect};
		}
		case 1: {
			const tag = pick(FORBIDDEN_TABLES);
			const data = Buffer.alloc(Math.floor(random() * 64));
			return {
				label: `${name} #${n} with ${tag}`,
				bytes: withExtraTable(base, tag, data),
				expect: C.FONT_FORBIDDEN_TABLE,
			};
		}
		case 2: {
			const numGlyphs = Math.floor(random() * 65_536);
			return {
				label: `${name} #${n} numGlyphs = ${numGlyphs}`,
				bytes: withNumGlyphs(base, numGlyphs),
				expect: numGlyphs > 20_000 ? C.FONT_TOO_MANY_GLYPHS : 'ok',
			};
		}
		case 3: {
			const fsType = Math.floor(random() * 65_536);
			return {
				label: `${name} #${n} fsType = ${fsType}`,
				bytes: withFsType(base, fsType),
				expect: fsType & 0x0002 ? C.FONT_EMBEDDING_RESTRICTED : 'ok',
			};
		}
		case 4: {
			// Byte flips anywhere in the header and table directory.
			const bytes = Buffer.from(base);
			const flips = 1 + Math.floor(random() * 4);
			for (let k = 0; k < flips; k++) {
				const at = Math.floor(random() * directoryEnd);
				bytes[at] = bytes[at]! ^ (1 + Math.floor(random() * 255));
			}
			return {label: `${name} #${n} ${flips} directory flips`, bytes, expect: 'any'};
		}
		default: {
			// Byte flips inside a table the validator reads fields from.
			const tag = pick(['maxp', 'name', 'OS/2']);
			const record = records.find((r) => r.tag === tag)!;
			const bytes = Buffer.from(base);
			const flips = 1 + Math.floor(random() * 8);
			for (let k = 0; k < flips; k++) {
				const at = record.offset + Math.floor(random() * record.length);
				bytes[at] = bytes[at]! ^ (1 + Math.floor(random() * 255));
			}
			return {label: `${name} #${n} ${flips} flips in ${tag}`, bytes, expect: 'any'};
		}
	}
}

/**
 * `total` mutants of both fixtures: every structural mutation (truncations, 0xFFFFFFFF offsets and
 * lengths, table counts 0 and 65,535, duplicated tags), then seeded random ones up to `total`.
 */
export function generateCorpus(seed = 0x1422, total = 2000): Array<Mutant> {
	const fixtures: Array<[FixtureName, Buffer]> = [
		['valid.ttf', loadFixture('valid.ttf')],
		['valid.otf', loadFixture('valid.otf')],
	];
	const mutants = fixtures.flatMap(([name, base]) => structuralMutants(name, base));
	const random = seededRandom(seed);
	let n = 0;
	while (mutants.length < total) {
		const [name, base] = fixtures[n % fixtures.length]!;
		mutants.push(randomMutant(name, base, random, n));
		n++;
	}
	return mutants.slice(0, total);
}
