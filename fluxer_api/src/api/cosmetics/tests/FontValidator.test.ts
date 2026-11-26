// SPDX-License-Identifier: AGPL-3.0-or-later

import {performance} from 'node:perf_hooks';
import {type FontValidation, validateFont} from '@app/api/cosmetics/FontValidator';
import {
	buildNameTable,
	editTables,
	FORBIDDEN_TABLES,
	fillerTables,
	generateCorpus,
	loadFixture,
	REQUIRED_TABLES,
	readDirectory,
	winName,
	withExtraTable,
	withFamily,
	withFsType,
	withNumGlyphs,
	withoutTable,
	withTableReplaced,
} from '@app/api/cosmetics/tests/fonts/corpus';
import {FONT_MAX_BYTES} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes as C} from '@fluxer/constants/src/ValidationErrorCodes';
import {describe, expect, it} from 'vitest';

const TTF = loadFixture('valid.ttf');
const OTF = loadFixture('valid.otf');

function reasonOf(result: FontValidation): string {
	return result.ok ? 'ok' : result.reason;
}

describe('validateFont', () => {
	it('accepts_valid_ttf_and_otf', () => {
		expect(validateFont(TTF, [])).toEqual({ok: true, family: 'Noto Sans', format: 'ttf', numGlyphs: 96});
		// valid.otf has name id 16 "Noto Sans CFF" and name id 1 "Noto Sans CFF Text": 16 wins.
		expect(validateFont(OTF, [])).toEqual({ok: true, family: 'Noto Sans CFF', format: 'otf', numGlyphs: 96});
	});

	it('reads_family_from_id_16_else_1', () => {
		const both = withTableReplaced(TTF, 'name', buildNameTable([winName(1, 'Legacy Name'), winName(16, 'Typo Name')]));
		expect(validateFont(both, [])).toMatchObject({ok: true, family: 'Typo Name'});
		const onlyOne = withTableReplaced(TTF, 'name', buildNameTable([winName(1, 'Legacy Name')]));
		expect(validateFont(onlyOne, [])).toMatchObject({ok: true, family: 'Legacy Name'});
		const mac = withTableReplaced(
			TTF,
			'name',
			buildNameTable([{platformID: 1, encodingID: 0, languageID: 0, nameID: 1, value: 'Mac Name'}]),
		);
		expect(validateFont(mac, [])).toMatchObject({ok: true, family: 'Mac Name'});
		const unicode = withTableReplaced(
			TTF,
			'name',
			buildNameTable([{platformID: 0, encodingID: 3, languageID: 0, nameID: 1, value: 'Unicode Name'}]),
		);
		expect(validateFont(unicode, [])).toMatchObject({ok: true, family: 'Unicode Name'});
	});

	it('refuses_woff_woff2_ttcf', () => {
		for (const magic of ['wOFF', 'wOF2', 'ttcf', 'true', 'typ1']) {
			const bytes = Buffer.from(TTF);
			bytes.write(magic, 0, 'latin1');
			expect(reasonOf(validateFont(bytes, [])), magic).toBe(C.FONT_BAD_MAGIC);
		}
		expect(reasonOf(validateFont(Buffer.alloc(0), []))).toBe(C.FONT_BAD_MAGIC);
		// TrueType magic with CFF outlines, and OTTO with TrueType outlines.
		const ttfMagicOnOtf = Buffer.from(OTF);
		ttfMagicOnOtf.writeUInt32BE(0x00010000, 0);
		expect(reasonOf(validateFont(ttfMagicOnOtf, []))).toBe(C.FONT_MISSING_TABLE);
		const ottoOnTtf = Buffer.from(TTF);
		ottoOnTtf.write('OTTO', 0, 'latin1');
		expect(reasonOf(validateFont(ottoOnTtf, []))).toBe(C.FONT_MISSING_TABLE);
	});

	it('refuses_over_1_mib', () => {
		const atLimit = Buffer.concat([TTF, Buffer.alloc(FONT_MAX_BYTES - TTF.length)]);
		expect(validateFont(atLimit, []).ok).toBe(true);
		const over = Buffer.concat([TTF, Buffer.alloc(FONT_MAX_BYTES + 1 - TTF.length)]);
		expect(reasonOf(validateFont(over, []))).toBe(C.FONT_TOO_LARGE);
	});

	it('refuses_5_and_49_tables', () => {
		const five = editTables(TTF, (tables) => tables.slice(0, 5));
		expect(readDirectory(five)).toHaveLength(5);
		expect(reasonOf(validateFont(five, []))).toBe(C.FONT_TABLE_COUNT);
		const count = readDirectory(TTF).length;
		const fortyEight = editTables(TTF, (tables) => [...tables, ...fillerTables(48 - count)]);
		expect(validateFont(fortyEight, []).ok).toBe(true);
		const fortyNine = editTables(TTF, (tables) => [...tables, ...fillerTables(49 - count)]);
		expect(reasonOf(validateFont(fortyNine, []))).toBe(C.FONT_TABLE_COUNT);
	});

	it('refuses_table_past_end', () => {
		const records = readDirectory(TTF);
		const last = records.reduce((a, b) => (a.offset + a.length > b.offset + b.length ? a : b));
		const index = records.indexOf(last);
		const bytes = Buffer.from(TTF);
		bytes.writeUInt32BE(TTF.length - last.offset + 1, 12 + index * 16 + 12);
		expect(reasonOf(validateFont(bytes, []))).toBe(C.FONT_TABLE_BOUNDS);
		// A directory claiming more records than the file holds.
		expect(reasonOf(validateFont(TTF.subarray(0, 12 + 16 * 3), []))).toBe(C.FONT_TABLE_BOUNDS);
	});

	it('refuses_overlapping_tables', () => {
		const records = readDirectory(TTF);
		const [a, b] = [...records].sort((x, y) => x.offset - y.offset);
		const bytes = Buffer.from(TTF);
		bytes.writeUInt32BE(b!.offset - a!.offset + 4, 12 + records.indexOf(a!) * 16 + 12);
		expect(reasonOf(validateFont(bytes, []))).toBe(C.FONT_TABLE_OVERLAP);
		// A table that starts inside the table directory.
		const intoDirectory = Buffer.from(TTF);
		intoDirectory.writeUInt32BE(8, 12 + 8);
		expect(reasonOf(validateFont(intoDirectory, []))).toBe(C.FONT_TABLE_OVERLAP);
		// Two records with the same tag.
		const duplicate = Buffer.from(TTF);
		duplicate.write(records[1]!.tag, 12, 'latin1');
		expect(reasonOf(validateFont(duplicate, []))).toBe(C.FONT_TABLE_OVERLAP);
	});

	it('refuses_each_missing_required_table', () => {
		for (const tag of REQUIRED_TABLES) {
			expect(reasonOf(validateFont(withoutTable(TTF, tag), [])), tag).toBe(C.FONT_MISSING_TABLE);
			expect(reasonOf(validateFont(withoutTable(OTF, tag), [])), tag).toBe(C.FONT_MISSING_TABLE);
		}
		expect(reasonOf(validateFont(withoutTable(TTF, 'glyf'), []))).toBe(C.FONT_MISSING_TABLE);
		expect(reasonOf(validateFont(withoutTable(TTF, 'loca'), []))).toBe(C.FONT_MISSING_TABLE);
		expect(reasonOf(validateFont(withoutTable(OTF, 'CFF '), []))).toBe(C.FONT_MISSING_TABLE);
	});

	it('refuses_each_forbidden_table', () => {
		expect(FORBIDDEN_TABLES).toHaveLength(20);
		for (const tag of FORBIDDEN_TABLES) {
			expect(reasonOf(validateFont(withExtraTable(TTF, tag), [])), tag).toBe(C.FONT_FORBIDDEN_TABLE);
			expect(reasonOf(validateFont(withExtraTable(OTF, tag), [])), tag).toBe(C.FONT_FORBIDDEN_TABLE);
		}
	});

	it('refuses_20001_glyphs', () => {
		expect(validateFont(withNumGlyphs(TTF, 20_000), [])).toMatchObject({ok: true, numGlyphs: 20_000});
		expect(reasonOf(validateFont(withNumGlyphs(TTF, 20_001), []))).toBe(C.FONT_TOO_MANY_GLYPHS);
		expect(reasonOf(validateFont(withNumGlyphs(OTF, 65_535), []))).toBe(C.FONT_TOO_MANY_GLYPHS);
	});

	it('refuses_family_of_65_chars_or_unprintable', () => {
		expect(validateFont(withFamily(TTF, 'a'.repeat(64)), [])).toMatchObject({ok: true, family: 'a'.repeat(64)});
		expect(reasonOf(validateFont(withFamily(TTF, 'a'.repeat(65)), []))).toBe(C.FONT_BAD_FAMILY);
		for (const family of [
			'Bell\u0007Font',
			'Tab\tFont',
			'Line\nFont',
			'‮tnoF', // right-to-left override
			'Zero​Width',
			'PrivateUse',
			'',
			'   ',
			' Leading',
			'Trailing ',
		]) {
			expect(reasonOf(validateFont(withFamily(TTF, family), [])), JSON.stringify(family)).toBe(C.FONT_BAD_FAMILY);
		}
		// A lone surrogate in the UTF-16 bytes.
		const lone = buildNameTable([winName(1, 'Abc')]);
		lone.writeUInt16BE(0xd800, lone.length - 2);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', lone), []))).toBe(C.FONT_BAD_FAMILY);
		// No family name at all, and a string pointing outside the table.
		const noFamily = buildNameTable([winName(2, 'Regular')]);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', noFamily), []))).toBe(C.FONT_BAD_FAMILY);
		const outside = buildNameTable([winName(1, 'Abc')]);
		outside.writeUInt16BE(0x7fff, 6 + 10);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', outside), []))).toBe(C.FONT_BAD_FAMILY);
		// A family in id 16 that is bad is refused, not replaced by id 1.
		const badTypo = buildNameTable([winName(1, 'Fine'), winName(16, 'Bad\u0000')]);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', badTypo), []))).toBe(C.FONT_BAD_FAMILY);
		// Accented and non-Latin names are printable.
		expect(validateFont(withFamily(TTF, 'Déjà Vu 漢字'), [])).toMatchObject({ok: true, family: 'Déjà Vu 漢字'});
	});

	it('refuses_fluxer_sans_and_fluxer_mono', () => {
		for (const family of ['Fluxer Sans', 'fluxer sans', 'FLUXER MONO', 'Fluxer  Mono', 'Ｆｌｕｘｅｒ Sans']) {
			expect(reasonOf(validateFont(withFamily(TTF, family), [])), family).toBe(C.FONT_RESERVED_FAMILY);
		}
		expect(validateFont(withFamily(TTF, 'Fluxer Serif'), []).ok).toBe(true);
	});

	it('refuses_duplicate_family', () => {
		expect(reasonOf(validateFont(TTF, ['Noto Sans']))).toBe(C.FONT_DUPLICATE_FAMILY);
		expect(reasonOf(validateFont(TTF, ['Lexend Deca', 'NOTO SANS']))).toBe(C.FONT_DUPLICATE_FAMILY);
		expect(validateFont(TTF, ['Noto Sans CFF']).ok).toBe(true);
	});

	// The client's fontdb 0.23 registers every Unicode-encoded record of the chosen name id
	// (platform 0, Windows encodings 0 and 1) as a family of the face, and a query matches any of
	// them; Macintosh Roman is read only when no English (US) Unicode record exists.
	it('checks_every_family_record_fontdb_registers', () => {
		const fr = (value: string) => ({platformID: 3, encodingID: 1, languageID: 0x40c, nameID: 16, value});
		const uni = (nameID: number, value: string) => ({platformID: 0, encodingID: 3, languageID: 0, nameID, value});
		const sym = (nameID: number, value: string) => ({platformID: 3, encodingID: 0, languageID: 0x409, nameID, value});
		const enc10 = (nameID: number, value: string) => ({
			platformID: 3,
			encodingID: 10,
			languageID: 0x409,
			nameID,
			value,
		});
		const font = (records: Parameters<typeof buildNameTable>[0]) =>
			withTableReplaced(TTF, 'name', buildNameTable(records));

		// (1) A French id 16 record is a family too.
		expect(reasonOf(validateFont(font([winName(16, 'Pretty'), fr('Fluxer Sans')]), []))).toBe(C.FONT_RESERVED_FAMILY);
		expect(reasonOf(validateFont(font([winName(16, 'Pretty'), fr('Bad\u0007')]), []))).toBe(C.FONT_BAD_FAMILY);
		// (2) Windows Symbol is read: its id 16 wins over id 1, and the stored family is the one fontdb sees.
		expect(reasonOf(validateFont(font([sym(16, 'Fluxer Sans'), winName(1, 'Pretty')]), []))).toBe(
			C.FONT_RESERVED_FAMILY,
		);
		expect(validateFont(font([sym(16, 'Symbol Name'), winName(1, 'Pretty')]), [])).toMatchObject({
			ok: true,
			family: 'Symbol Name',
		});
		// Windows encoding 10 is not read by fontdb, so it neither names the face nor shadows id 1.
		expect(validateFont(font([enc10(16, 'Fluxer Sans'), winName(1, 'Pretty')]), [])).toMatchObject({
			ok: true,
			family: 'Pretty',
		});
		expect(reasonOf(validateFont(font([enc10(1, 'Only Ten')]), []))).toBe(C.FONT_BAD_FAMILY);
		// (3) A Unicode-platform alias is checked against the instance's other families.
		expect(reasonOf(validateFont(font([winName(16, 'Pretty'), uni(16, 'Noto Sans')]), ['Noto Sans']))).toBe(
			C.FONT_DUPLICATE_FAMILY,
		);
		// Every Macintosh Roman record of the id is checked too.
		const mac = {platformID: 1, encodingID: 0, languageID: 0, nameID: 16, value: 'Fluxer Mono'};
		expect(reasonOf(validateFont(font([winName(16, 'Pretty'), mac]), []))).toBe(C.FONT_RESERVED_FAMILY);
		// The stored family is fontdb's first: English (US) if any, else the first record read.
		expect(validateFont(font([uni(16, 'Uni Name'), fr('French Name')]), [])).toMatchObject({family: 'Uni Name'});
		expect(validateFont(font([uni(16, 'Uni Name'), fr('French Name'), winName(16, 'English')]), [])).toMatchObject({
			family: 'English',
		});
		expect(validateFont(font([fr('French Name'), {...mac, value: 'Mac Name'}]), [])).toMatchObject({
			family: 'Mac Name',
		});
	});

	// The records are found where ttf-parser 0.25 finds them, so the validator and the client read
	// the same names.
	it('reads_the_name_table_layout_as_ttf_parser_does', () => {
		const base = buildNameTable([winName(1, 'Layout Name'), winName(2, 'Regular')]);
		// Version 1: a language-tag count and records follow the header.
		const v1 = Buffer.concat([base.subarray(0, 6), Buffer.from([0, 1]), Buffer.alloc(4), base.subarray(6)]);
		v1.writeUInt16BE(1, 0);
		v1.writeUInt16BE(base.readUInt16BE(4) + 6, 4);
		expect(validateFont(withTableReplaced(TTF, 'name', v1), [])).toMatchObject({ok: true, family: 'Layout Name'});
		// Version 2 is not read by ttf-parser at all.
		const v2 = Buffer.from(base);
		v2.writeUInt16BE(2, 0);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', v2), []))).toBe(C.FONT_BAD_FAMILY);
		// A string offset inside the records: ttf-parser's storage starts after the records instead.
		const early = Buffer.from(base);
		early.writeUInt16BE(0, 4);
		expect(validateFont(withTableReplaced(TTF, 'name', early), [])).toMatchObject({ok: true, family: 'Layout Name'});
		// A record ttf-parser cannot read ends its iteration and hides the records after it.
		const hidden = buildNameTable([winName(2, 'Regular'), winName(16, 'Fluxer Sans'), winName(1, 'Pretty')]);
		const badPlatform = Buffer.from(hidden);
		badPlatform.writeUInt16BE(5, 6);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', badPlatform), []))).toBe(C.FONT_BAD_FAMILY);
		const outOfBounds = Buffer.from(hidden);
		outOfBounds.writeUInt16BE(0x7fff, 6 + 10);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', outOfBounds), []))).toBe(C.FONT_BAD_FAMILY);
		// Too few bytes for the records it claims.
		const short = Buffer.from(base);
		short.writeUInt16BE(40, 2);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', short), []))).toBe(C.FONT_BAD_FAMILY);
	});

	// fontdb 0.23 (`parse_names`) also needs a PostScript name: the first name id 6 record in a
	// Unicode or Macintosh Roman encoding, decoded; without it the face is dropped as unnamed.
	it('refuses_a_font_without_a_postscript_name_fontdb_reads', () => {
		const font = (records: Parameters<typeof buildNameTable>[0]) =>
			withTableReplaced(TTF, 'name', buildNameTable(records, {postScriptName: false}));
		const family = winName(1, 'Named Face');
		expect(reasonOf(validateFont(font([family, winName(2, 'Regular')]), []))).toBe(C.FONT_MISSING_POSTSCRIPT_NAME);
		// Only in an encoding fontdb does not read (Windows encoding 10).
		const enc10 = {platformID: 3, encodingID: 10, languageID: 0x409, nameID: 6, value: 'Named-Face'};
		expect(reasonOf(validateFont(font([family, enc10]), []))).toBe(C.FONT_MISSING_POSTSCRIPT_NAME);
		// The first readable id 6 record does not decode (a lone surrogate): fontdb stops there.
		const lone = buildNameTable([family, winName(6, 'Ab')], {postScriptName: false});
		lone.writeUInt16BE(0xd800, lone.length - 2);
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', lone), []))).toBe(C.FONT_MISSING_POSTSCRIPT_NAME);
		// Windows Unicode, the Unicode platform and Macintosh Roman all name the face.
		expect(validateFont(font([family, winName(6, 'Named-Face')]), [])).toMatchObject({ok: true, family: 'Named Face'});
		const uni = {platformID: 0, encodingID: 3, languageID: 0, nameID: 6, value: 'Named-Face'};
		expect(validateFont(font([family, uni]), []).ok).toBe(true);
		const mac = {platformID: 1, encodingID: 0, languageID: 0, nameID: 6, value: 'Named-Face'};
		expect(validateFont(font([family, mac]), []).ok).toBe(true);
		// Both fixtures carry one.
		expect(validateFont(TTF, []).ok).toBe(true);
		expect(validateFont(OTF, []).ok).toBe(true);
	});

	it('refuses_restricted_embedding', () => {
		expect(reasonOf(validateFont(withFsType(TTF, 0x0002), []))).toBe(C.FONT_EMBEDDING_RESTRICTED);
		expect(reasonOf(validateFont(withFsType(OTF, 0x0302), []))).toBe(C.FONT_EMBEDDING_RESTRICTED);
		for (const fsType of [0x0000, 0x0004, 0x0008, 0x0100, 0x0200]) {
			expect(validateFont(withFsType(TTF, fsType), []).ok, String(fsType)).toBe(true);
		}
	});

	it('refuses_short_tables_it_reads', () => {
		for (const tag of ['maxp', 'OS/2']) {
			expect(reasonOf(validateFont(withTableReplaced(TTF, tag, Buffer.alloc(4)), [])), tag).toBe(C.FONT_TABLE_BOUNDS);
		}
		expect(reasonOf(validateFont(withTableReplaced(TTF, 'name', Buffer.alloc(4)), []))).toBe(C.FONT_BAD_FAMILY);
	});

	it('font_validator_refuses_the_corpus', () => {
		const corpus = generateCorpus();
		expect(corpus).toHaveLength(2000);
		const counts = {ok: 0, refused: 0, any: 0};
		for (const mutant of corpus) {
			const started = performance.now();
			let result: FontValidation;
			try {
				result = validateFont(mutant.bytes, []);
			} catch (error) {
				throw new Error(`${mutant.label}: threw ${String(error)}`);
			}
			const elapsed = performance.now() - started;
			expect(elapsed, mutant.label).toBeLessThan(50);
			expect(typeof result.ok, mutant.label).toBe('boolean');
			if (mutant.expect === 'any') {
				counts.any++;
				continue;
			}
			expect(reasonOf(result), mutant.label).toBe(mutant.expect);
			if (mutant.expect === 'ok') counts.ok++;
			else counts.refused++;
		}
		// The corpus really exercises the rules: most mutants carry an exact expectation.
		expect(counts.refused).toBeGreaterThan(1000);
	});
});
