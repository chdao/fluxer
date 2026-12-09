// SPDX-License-Identifier: AGPL-3.0-or-later

import {DEFAULT_RESTRICTED_LIMITS, DEFAULT_STOCK_LIMITS} from '@fluxer/limits/src/LimitDefaults';
import {resolveLimit} from '@fluxer/limits/src/LimitResolver';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {describe, expect, it} from 'vitest';

describe('cosmetics limit defaults', () => {
	it('limit_defaults_match_spec', () => {
		for (const limits of [DEFAULT_STOCK_LIMITS, DEFAULT_RESTRICTED_LIMITS]) {
			expect(limits.max_guild_nameplates).toBe(20);
			expect(limits.nameplate_upload_max_size).toBe(8_388_608);
			expect(limits.feature_member_cosmetics).toBe(1);
			expect(limits.member_cosmetics_everywhere_per_minute).toBe(3);
			expect(limits.member_cosmetics_saves_per_minute).toBe(10);
		}
	});

	it('max_personal_nameplates_defaults_to_1_stock_and_restricted', () => {
		expect(DEFAULT_STOCK_LIMITS.max_personal_nameplates).toBe(1);
		expect(DEFAULT_RESTRICTED_LIMITS.max_personal_nameplates).toBe(1);
	});

	it('feature_flag_banners_defaults_on_stock_and_restricted', () => {
		expect(DEFAULT_STOCK_LIMITS.feature_flag_banners).toBe(1);
		expect(DEFAULT_RESTRICTED_LIMITS.feature_flag_banners).toBe(1);
	});

	it('the_limit_key_defaults_to_one', () => {
		expect(DEFAULT_STOCK_LIMITS.feature_preset_banners).toBe(1);
		expect(DEFAULT_RESTRICTED_LIMITS.feature_preset_banners).toBe(1);
	});
});

describe('nameplate_upload_max_size in both contexts', () => {
	/** The hosted stock rules, as `createDefaultLimitConfig` builds them: a premium upgrade over the default. */
	const stockRules: LimitConfigSnapshot = {
		traitDefinitions: ['premium'],
		rules: [
			{id: 'premium', filters: {traits: ['premium']}, limits: {...DEFAULT_STOCK_LIMITS}},
			{id: 'default', limits: {...DEFAULT_RESTRICTED_LIMITS}},
		],
	};

	it('guild_context_upload_size_unchanged_for_stock_rules', () => {
		for (const traits of [new Set<string>(), new Set(['premium'])]) {
			const ctx = {traits, guildFeatures: new Set<string>()};
			expect(resolveLimit(stockRules, ctx, 'nameplate_upload_max_size', {evaluationContext: 'guild'})).toBe(
				8 * 1024 * 1024,
			);
		}
	});

	// Scope `both`: an admin's default rule governs personal uploads (user context) as well as community ones.
	it('user_context_reads_the_default_rule', () => {
		const snapshot: LimitConfigSnapshot = {
			traitDefinitions: [],
			rules: [{id: 'default', limits: {...DEFAULT_STOCK_LIMITS, nameplate_upload_max_size: 1_000_000}}],
		};
		const ctx = {traits: new Set<string>(), guildFeatures: new Set<string>()};
		expect(resolveLimit(snapshot, ctx, 'nameplate_upload_max_size', {evaluationContext: 'user'})).toBe(1_000_000);
		expect(resolveLimit(snapshot, ctx, 'nameplate_upload_max_size', {evaluationContext: 'guild'})).toBe(1_000_000);
	});
});
