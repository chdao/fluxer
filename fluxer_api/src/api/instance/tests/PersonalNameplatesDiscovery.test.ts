// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {
	personalLimitMayBeBelow,
	personalNameplateLimit,
	personalNameplatesAvailable,
} from '@app/api/cosmetics/PersonalNameplateAvailability';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {PERSONAL_NAMEPLATES_CEILING} from '@fluxer/constants/src/CosmeticsConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

interface DiscoveryResponse {
	features: {
		game_icons?: boolean;
		member_cosmetics?: boolean;
		personal_nameplates?: boolean;
		presence_activities?: boolean;
	};
}

interface SessionData {
	disabled_gateway_features?: Array<string>;
	enabled_gateway_features?: Array<string>;
}

type LimitValues = LimitConfigSnapshot['rules'][number]['limits'];

function snapshot(rules: LimitConfigSnapshot['rules']): LimitConfigSnapshot {
	return {traitDefinitions: ['premium', 'staff'], rules};
}

describe('personal nameplates capability versus limits', () => {
	it('zero_in_every_rule_turns_it_off_for_everyone', () => {
		// A rule with filters only ever raises a value: 0 for everyone but 1 for premium users is still on.
		expect(
			personalNameplatesAvailable(
				snapshot([
					{id: 'off', limits: {max_personal_nameplates: 0}},
					{id: 'premium', filters: {traits: ['premium']}, limits: {max_personal_nameplates: 1}},
				]),
			),
		).toBe(true);
		expect(
			personalNameplatesAvailable(
				snapshot([
					{id: 'off', limits: {max_personal_nameplates: 0}},
					{id: 'premium', filters: {traits: ['premium']}, limits: {max_personal_nameplates: 0}},
				]),
			),
		).toBe(false);
		expect(personalNameplatesAvailable(snapshot([]))).toBe(true);
		expect(personalNameplatesAvailable(null)).toBe(true);
	});

	it('needs_member_cosmetics_for_someone', () => {
		expect(personalNameplatesAvailable(snapshot([{id: 'off', limits: {feature_member_cosmetics: 0}}]))).toBe(false);
		expect(
			personalNameplatesAvailable(
				snapshot([
					{id: 'off', limits: {feature_member_cosmetics: 0}},
					{id: 'premium', filters: {traits: ['premium']}, limits: {feature_member_cosmetics: 1}},
				]),
			),
		).toBe(true);
	});

	it('limit_is_clamped_to_ceiling', () => {
		expect(personalNameplateLimit(null, snapshot([{id: 'many', limits: {max_personal_nameplates: 50}}]))).toBe(
			PERSONAL_NAMEPLATES_CEILING,
		);
		expect(personalNameplateLimit(null, snapshot([{id: 'three', limits: {max_personal_nameplates: 3}}]))).toBe(3);
		expect(personalNameplateLimit(null, snapshot([{id: 'off', limits: {max_personal_nameplates: 0}}]))).toBe(0);
		expect(personalNameplateLimit(null, snapshot([]))).toBe(1);
		expect(personalNameplateLimit(null, null)).toBe(1);
	});

	it('limit_may_be_below_only_when_a_rule_says_so', () => {
		expect(personalLimitMayBeBelow(1, snapshot([]))).toBe(false);
		expect(personalLimitMayBeBelow(1, null)).toBe(false);
		expect(personalLimitMayBeBelow(1, snapshot([{id: 'off', limits: {max_personal_nameplates: 0}}]))).toBe(true);
		expect(
			personalLimitMayBeBelow(
				1,
				snapshot([{id: 'premium', filters: {traits: ['premium']}, limits: {max_personal_nameplates: 0}}]),
			),
		).toBe(true);
		// Stock gives 1: a slot at 1 or above may be beyond someone's limit.
		expect(personalLimitMayBeBelow(2, snapshot([]))).toBe(true);
		expect(personalLimitMayBeBelow(3, snapshot([{id: 'many', limits: {max_personal_nameplates: 5}}]))).toBe(true);
		expect(personalLimitMayBeBelow(0, snapshot([{id: 'off', limits: {max_personal_nameplates: 0}}]))).toBe(false);
	});
});

describe('personal nameplates capability', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	async function sessionReady(existing?: TestAccount): Promise<SessionData> {
		const account = existing ?? (await createTestAccount(harness));
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		return response.data;
	}

	async function discovery(): Promise<DiscoveryResponse> {
		return createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
	}

	async function limitAdmin(): Promise<TestAccount> {
		return setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
	}

	/**
	 * Runs `body` with `values` in every rule and in one rule matching everyone, then restores the limits.
	 * With `trait`, a last rule sets `traitValues` for users with that trait.
	 */
	async function withLimits(
		values: LimitValues,
		body: () => Promise<void>,
		trait?: {name: string; values: LimitValues},
	): Promise<void> {
		const admin = await limitAdmin();
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (
			rules: LimitConfigSnapshot['rules'],
			traitDefinitions: LimitConfigSnapshot['traitDefinitions'] = current.limit_config.traitDefinitions,
		) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions, rules}})
				.expect(200)
				.execute();
		};
		const everyRule = current.limit_config.rules.map((rule) => ({...rule, limits: {...rule.limits, ...values}}));
		const traitRule = trait ? [{id: 'personal_trait', filters: {traits: [trait.name]}, limits: trait.values}] : [];
		const traitDefinitions = trait
			? [...new Set([...current.limit_config.traitDefinitions, trait.name])]
			: current.limit_config.traitDefinitions;
		await write([...everyRule, {id: 'personal_everyone', limits: values}, ...traitRule], traitDefinitions);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules);
		}
	}

	it('well_known_advertises_personal_nameplates', async () => {
		const response = await discovery();
		expect(response.features.personal_nameplates).toBe(true);
		expect(response.features.member_cosmetics).toBe(true);
		expect(response.features.game_icons).toBe(true);
		await withLimits({max_personal_nameplates: 0}, async () => {
			const off = await discovery();
			expect(off.features.personal_nameplates).toBe(false);
			expect(off.features.member_cosmetics).toBe(true);
			expect(off.features.game_icons).toBe(true);
		});
		await withLimits({feature_member_cosmetics: 0}, async () => {
			const off = await discovery();
			expect(off.features.personal_nameplates).toBe(false);
			expect(off.features.member_cosmetics).toBe(false);
			expect(off.features.game_icons).toBe(true);
		});
		expect((await discovery()).features.personal_nameplates).toBe(true);
	});

	it('zero_in_every_rule_turns_it_off_for_everyone', async () => {
		await withLimits(
			{max_personal_nameplates: 0},
			async () => {
				expect((await discovery()).features.personal_nameplates).toBe(true);
			},
			{name: 'premium', values: {max_personal_nameplates: 1}},
		);
		await withLimits(
			{max_personal_nameplates: 0},
			async () => {
				expect((await discovery()).features.personal_nameplates).toBe(false);
			},
			{name: 'premium', values: {max_personal_nameplates: 0}},
		);
	});

	it('ready_drops_personal_nameplates_when_off_for_everyone', async () => {
		expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
		await withLimits({max_personal_nameplates: 0}, async () => {
			expect((await sessionReady()).disabled_gateway_features).toEqual(['personal_nameplates']);
		});
		await withLimits({max_personal_nameplates: 0, feature_game_icons: 0}, async () => {
			expect((await sessionReady()).disabled_gateway_features).toEqual(['game_icons', 'personal_nameplates']);
		});
		await withLimits({feature_member_cosmetics: 0}, async () => {
			expect((await sessionReady()).disabled_gateway_features).toEqual([
				'member_cosmetics',
				'personal_nameplates',
				'flag_banners',
				'nameplate_switches_external',
				'preset_banners',
			]);
		});
		await withLimits({max_personal_nameplates: 3}, async () => {
			expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
		});
		expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
	});

	it('session_data_opts_in', async () => {
		expect((await sessionReady()).enabled_gateway_features).toEqual([
			'personal_nameplates',
			'flag_banners',
			'guild_tags',
			'nameplate_switches_external',
			'unread_counts',
			'preset_banners',
		]);
		await withLimits({max_personal_nameplates: 0, feature_member_cosmetics: 0, feature_game_icons: 0}, async () => {
			expect((await sessionReady()).enabled_gateway_features).toEqual([
				'personal_nameplates',
				'flag_banners',
				'guild_tags',
				'nameplate_switches_external',
				'unread_counts',
				'preset_banners',
			]);
		});
	});

	it('user_at_zero_keeps_the_capability', async () => {
		// The capability is per instance: a user whose own limit is 0 can still list and delete what they have.
		const atZero = await createTestAccount(harness);
		const withTrait = await createTestAccount(harness);
		const admin = await limitAdmin();
		await createBuilder(harness, admin.token)
			.put(`/admin/users/${withTrait.userId}/traits`)
			.body({traits: ['personal']})
			.expect(200)
			.execute();
		await withLimits(
			{max_personal_nameplates: 0},
			async () => {
				expect((await discovery()).features.personal_nameplates).toBe(true);
				const ready = await sessionReady(atZero);
				expect(ready.disabled_gateway_features).toBeUndefined();
				expect(ready.enabled_gateway_features).toEqual([
					'personal_nameplates',
					'flag_banners',
					'guild_tags',
					'nameplate_switches_external',
					'unread_counts',
					'preset_banners',
				]);
				expect((await sessionReady(withTrait)).disabled_gateway_features).toBeUndefined();
			},
			{name: 'personal', values: {max_personal_nameplates: 1}},
		);
	});

	it('limit_is_clamped_to_ceiling', async () => {
		await withLimits({max_personal_nameplates: PERSONAL_NAMEPLATES_CEILING}, async () => {
			expect(personalNameplateLimit(null)).toBe(PERSONAL_NAMEPLATES_CEILING);
		});
		expect(personalNameplateLimit(null)).toBe(1);
	});
});
