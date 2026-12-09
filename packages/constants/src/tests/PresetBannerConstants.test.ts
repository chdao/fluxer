// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	FLAG_BANNER_CODE_PATTERN,
	isFlagBannerCode,
	isPresetBannerCode,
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
