// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	ALL_PRESET_BANNER_CODES,
	FLAG_BANNER_CODE_PATTERN,
	isFlagBannerCode,
	isPersonalPresetBannerCode,
	isPresetBannerCode,
	PERSONAL_PRESET_BANNER_CODES,
	PRESET_BANNER_CODE_PATTERN,
	PRESET_BANNER_CODES,
} from '@fluxer/constants/src/CosmeticsConstants';
import {LIMIT_KEY_METADATA, LIMIT_KEY_SCOPES, LIMIT_KEYS} from '@fluxer/constants/src/LimitConfigMetadata';
import {describe, expect, it} from 'vitest';

describe('preset banner codes', () => {
	it('the_list_is_the_twenty_codes_in_order', () => {
		expect([...PRESET_BANNER_CODES]).toEqual([
			'borealis',
			'sunset',
			'ocean',
			'ember',
			'forest',
			'dusk',
			'grape',
			'carbon',
			'blueprint',
			'halftone',
			'awning',
			'starfield',
			'topo',
			'synthwave',
			'graphite',
			'crimson',
			'cobalt',
			'emerald',
			'gold',
			'pearl',
		]);
		expect(new Set(PRESET_BANNER_CODES).size).toBe(20);
		expect(Object.isFrozen(PRESET_BANNER_CODES)).toBe(true);
	});

	it('every_code_matches_the_pattern', () => {
		expect(PRESET_BANNER_CODE_PATTERN.source).toBe('^[a-z][a-z0-9_]{1,15}$');
		for (const code of PRESET_BANNER_CODES) {
			expect(code, code).toMatch(PRESET_BANNER_CODE_PATTERN);
			expect(isPresetBannerCode(code), code).toBe(true);
		}
	});

	it('no_code_has_a_flag_codes_shape', () => {
		for (const code of PRESET_BANNER_CODES) {
			expect(FLAG_BANNER_CODE_PATTERN.test(code), code).toBe(false);
			expect(isFlagBannerCode(code), code).toBe(false);
		}
	});

	it('the_guard_refuses_other_text', () => {
		for (const value of [
			'Ocean',
			'OCEAN',
			'ocean ',
			' ocean',
			'x',
			'a_very_long_code_name',
			'',
			'nope',
			'CA',
			7,
			null,
			undefined,
			{},
		]) {
			expect(isPresetBannerCode(value), JSON.stringify(value)).toBe(false);
		}
	});
});

describe('personal preset banner codes', () => {
	it('the_personal_list_is_spacecity_alone', () => {
		expect([...PERSONAL_PRESET_BANNER_CODES]).toEqual(['spacecity']);
		expect(Object.isFrozen(PERSONAL_PRESET_BANNER_CODES)).toBe(true);
	});

	it('the_lists_do_not_overlap_and_all_is_shared_then_personal', () => {
		for (const code of PERSONAL_PRESET_BANNER_CODES) {
			expect((PRESET_BANNER_CODES as ReadonlyArray<string>).includes(code), code).toBe(false);
		}
		expect([...ALL_PRESET_BANNER_CODES]).toEqual([...PRESET_BANNER_CODES, ...PERSONAL_PRESET_BANNER_CODES]);
		expect(new Set(ALL_PRESET_BANNER_CODES).size).toBe(ALL_PRESET_BANNER_CODES.length);
		expect(Object.isFrozen(ALL_PRESET_BANNER_CODES)).toBe(true);
	});

	it('a_personal_code_is_a_preset_code_of_the_same_shape', () => {
		for (const code of PERSONAL_PRESET_BANNER_CODES) {
			expect(code, code).toMatch(PRESET_BANNER_CODE_PATTERN);
			expect(isPresetBannerCode(code), code).toBe(true);
			expect(isPersonalPresetBannerCode(code), code).toBe(true);
			expect(isFlagBannerCode(code), code).toBe(false);
		}
	});

	it('only_personal_codes_are_personal', () => {
		for (const value of [...PRESET_BANNER_CODES, 'SpaceCity', 'spacecity ', 'nope', '', null, undefined, 7]) {
			expect(isPersonalPresetBannerCode(value), JSON.stringify(value)).toBe(false);
		}
	});
});

describe('preset banner limit key', () => {
	it('feature_preset_banners_is_a_user_toggle', () => {
		expect(LIMIT_KEYS as ReadonlyArray<string>).toContain('feature_preset_banners');
		const index = LIMIT_KEYS.indexOf('feature_preset_banners');
		// The list is sorted: after per-guild profiles, before unread counts.
		expect(LIMIT_KEYS[index - 1]).toBe('feature_per_guild_profiles');
		expect(LIMIT_KEYS[index + 1]).toBe('feature_unread_counts');
		expect(LIMIT_KEY_SCOPES.feature_preset_banners).toBe('user');
		expect(LIMIT_KEY_METADATA.feature_preset_banners).toEqual({
			key: 'feature_preset_banners',
			label: 'Preset Banners',
			description: 'Wear one of the built-in name banners in communities (needs member cosmetics)',
			category: 'features',
			scope: 'user',
			isToggle: true,
		});
	});
});
