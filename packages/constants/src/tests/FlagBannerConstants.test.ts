// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	FLAG_BANNER_ALL_CODES,
	FLAG_BANNER_CODE_PATTERN,
	FLAG_BANNER_CODES,
	FLAG_BANNER_SUBDIVISION_CODES,
	isFlagBannerCode,
} from '@fluxer/constants/src/CosmeticsConstants';
import {LIMIT_KEY_METADATA, LIMIT_KEY_SCOPES, LIMIT_KEYS} from '@fluxer/constants/src/LimitConfigMetadata';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import {describe, expect, it} from 'vitest';

describe('flag banner codes', () => {
	it('flag_banner_codes_are_the_249_assigned_codes_plus_eu_and_un', () => {
		expect(FLAG_BANNER_CODES).toHaveLength(251);
		for (const code of FLAG_BANNER_CODES) expect(code).toMatch(/^[A-Z]{2}$/);
		expect(new Set(FLAG_BANNER_CODES).size).toBe(FLAG_BANNER_CODES.length);
		expect([...FLAG_BANNER_CODES]).toEqual([...FLAG_BANNER_CODES].sort());
		expect(FLAG_BANNER_CODES).toContain('EU');
		expect(FLAG_BANNER_CODES).toContain('UN');
		expect(Object.isFrozen(FLAG_BANNER_CODES)).toBe(true);
	});

	it('flag_banner_codes_spot_checks', () => {
		for (const code of ['CA', 'FR', 'GB', 'US', 'ZW', 'AX', 'SS', 'BQ', 'CW', 'SX', 'EU', 'UN']) {
			expect(isFlagBannerCode(code), code).toBe(true);
		}
		// Not officially assigned, reserved, or not alpha-2.
		for (const code of ['XK', 'UK', 'EL', 'AN', 'YU', 'ZZ', 'ca', 'Ca', 'CAN', 'C', '', ' CA', 'CA ', 'C1']) {
			expect(isFlagBannerCode(code), code).toBe(false);
		}
		expect(isFlagBannerCode(null)).toBe(false);
		expect(isFlagBannerCode(42)).toBe(false);
	});
});

describe('flag banner subdivision codes', () => {
	it('subdivision_codes_are_quebec_and_maryland', () => {
		expect([...FLAG_BANNER_SUBDIVISION_CODES]).toEqual(['CA-QC', 'US-MD']);
		expect([...FLAG_BANNER_SUBDIVISION_CODES]).toEqual([...FLAG_BANNER_SUBDIVISION_CODES].sort());
		for (const code of FLAG_BANNER_SUBDIVISION_CODES) expect(code).toMatch(/^[A-Z]{2}-[A-Z0-9]{1,3}$/);
		expect(FLAG_BANNER_ALL_CODES).toHaveLength(253);
		for (const code of FLAG_BANNER_ALL_CODES) expect(code).toMatch(FLAG_BANNER_CODE_PATTERN);
	});

	it('subdivision_codes_validate_exactly', () => {
		expect(isFlagBannerCode('CA-QC')).toBe(true);
		expect(isFlagBannerCode('US-MD')).toBe(true);
		// Unlisted (valid shape), wrong case, wrong separator, no separator, 4-char subdivision, other shapes.
		for (const code of [
			'CA-XX',
			'CA-ON',
			'US-NY',
			'ca-qc',
			'Ca-Qc',
			'CA_QC',
			'CAQC',
			'CA-QCQC',
			'CA-QC1',
			'CA-',
			'-QC',
			'CA--QC',
			'CA-qc',
			'XX-QC',
		]) {
			expect(isFlagBannerCode(code), code).toBe(false);
		}
	});
});

describe('flag banner limit key and trait', () => {
	it('feature_flag_banners_is_a_user_toggle', () => {
		expect(LIMIT_KEYS as ReadonlyArray<string>).toContain('feature_flag_banners');
		expect(LIMIT_KEY_SCOPES.feature_flag_banners).toBe('user');
		expect(LIMIT_KEY_METADATA.feature_flag_banners).toMatchObject({
			key: 'feature_flag_banners',
			category: 'features',
			scope: 'user',
			isToggle: true,
		});
		expect(LIMIT_KEY_METADATA.feature_flag_banners.label.length).toBeGreaterThan(0);
	});

	it('no_flag_banners_trait_exists', () => {
		expect(UserTraits.NO_FLAG_BANNERS).toBe('no_flag_banners');
	});
});
