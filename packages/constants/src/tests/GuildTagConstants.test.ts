// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	NAMEPLATE_FLAGS,
	NAMEPLATE_FLAGS_MASKS,
	NAMEPLATE_FLAGS_SUPPORTED,
} from '@fluxer/constants/src/CosmeticsConstants';
import {
	GUILD_TAG_TEXT_MAX_GRAPHEMES,
	type GuildTagTextRefusal,
	isValidGuildTagText,
	validateGuildTagText,
} from '@fluxer/constants/src/GuildTagConstants';
import {LIMIT_KEY_METADATA, LIMIT_KEY_SCOPES, LIMIT_KEYS} from '@fluxer/constants/src/LimitConfigMetadata';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import {describe, expect, it} from 'vitest';
import tableJson from '../../fixtures/guild_tags/text_validation.json';

interface ValidationTable {
	accepted: Array<{input: string; text: string; note?: string}>;
	refused: Array<{input: string; reason: GuildTagTextRefusal; note?: string}>;
}

/** The shared table (`fixtures/guild_tags/text_validation.json`), which the client runs too. */
const table = tableJson as ValidationTable;

describe('guild tag text', () => {
	it.each(table.accepted.map((row) => [row.note ?? row.input, row] as const))('accepts %s', (_name, row) => {
		expect(validateGuildTagText(row.input)).toEqual({ok: true, text: row.text});
	});

	it.each(table.refused.map((row) => [row.note ?? row.input, row] as const))('refuses %s', (_name, row) => {
		expect(validateGuildTagText(row.input)).toEqual({ok: false, reason: row.reason});
	});

	it('the_table_covers_the_contract_cases', () => {
		const accepted = new Set(table.accepted.map((row) => row.input));
		for (const input of ['CUBE', 'ab', '東京', 'Ω1', 'ÉTÉ', 'A', 'ABCD']) {
			expect(accepted.has(input), input).toBe(true);
		}
		const refused = new Set(table.refused.map((row) => row.input));
		for (const input of ['', 'ABCDE', ' ', 'a b', '\u{1F600}', 'a.b', 'a‍b', 'a​b', '‮ab', '́', 'a\u0000']) {
			expect(refused.has(input), JSON.stringify(input)).toBe(true);
		}
	});

	it('ete_is_three_graphemes_and_counts_graphemes_not_code_units', () => {
		expect(validateGuildTagText('E\u0301TE\u0301E\u0301')).toEqual({ok: true, text: '\u00c9T\u00c9\u00c9'});
		expect(validateGuildTagText('\u{20000}\u{20001}\u{20002}\u{20003}').ok).toBe(true);
		expect(validateGuildTagText('\u{20000}\u{20001}\u{20002}\u{20003}\u{20004}')).toEqual({
			ok: false,
			reason: 'too_many_graphemes',
		});
		expect(GUILD_TAG_TEXT_MAX_GRAPHEMES).toBe(4);
	});

	it('refuses_non_strings', () => {
		expect(validateGuildTagText(5)).toEqual({ok: false, reason: 'not_a_string'});
		expect(validateGuildTagText(null)).toEqual({ok: false, reason: 'not_a_string'});
		expect(isValidGuildTagText(undefined)).toBe(false);
	});
});

describe('guild tag flags, limit and trait', () => {
	it('hide_other_tags_is_bit_3_and_settable', () => {
		expect(NAMEPLATE_FLAGS.HIDE_OTHER_TAGS).toBe(8);
		// Bits 1 and 4 joined with charles/fluxer-native#1541: every non-empty subset of the five bits.
		expect(NAMEPLATE_FLAGS_SUPPORTED).toBe(1 | 2 | 4 | 8 | 16);
		expect([...NAMEPLATE_FLAGS_MASKS]).toEqual(Array.from({length: 31}, (_, index) => index + 1));
		for (const mask of NAMEPLATE_FLAGS_MASKS) expect(mask & ~NAMEPLATE_FLAGS_SUPPORTED).toBe(0);
	});

	it('feature_guild_tags_is_a_user_toggle_and_no_guild_tag_a_trait', () => {
		expect(LIMIT_KEYS).toContain('feature_guild_tags');
		expect(LIMIT_KEY_SCOPES.feature_guild_tags).toBe('user');
		expect(LIMIT_KEY_METADATA.feature_guild_tags.isToggle).toBe(true);
		expect(UserTraits.NO_GUILD_TAG).toBe('no_guild_tag');
	});
});
