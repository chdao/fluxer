// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, setUserACLs} from '@app/api/auth/tests/AuthTestUtils';
import {memberCosmeticsAvailable} from '@app/api/cosmetics/MemberCosmeticsView';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

interface DiscoveryResponse {
	features: {member_cosmetics?: boolean; presence_activities?: boolean; soundboard?: boolean};
}

function snapshot(rules: LimitConfigSnapshot['rules']): LimitConfigSnapshot {
	return {traitDefinitions: ['premium', 'staff'], rules};
}

describe('member cosmetics capability versus limits', () => {
	it('available_with_the_defaults', () => {
		expect(memberCosmeticsAvailable(snapshot([]))).toBe(true);
		expect(memberCosmeticsAvailable(null)).toBe(true);
	});

	it('unavailable_when_every_rule_turns_it_off', () => {
		expect(memberCosmeticsAvailable(snapshot([{id: 'off', limits: {feature_member_cosmetics: 0}}]))).toBe(false);
		expect(
			memberCosmeticsAvailable(
				snapshot([
					{id: 'off', limits: {feature_member_cosmetics: 0}},
					{id: 'premium', filters: {traits: ['premium']}, limits: {feature_member_cosmetics: 0}},
				]),
			),
		).toBe(false);
	});

	it('available_when_some_users_keep_it', () => {
		// Off for everyone but premium users: someone can wear, so the client should show the feature.
		expect(
			memberCosmeticsAvailable(
				snapshot([
					{id: 'off', limits: {feature_member_cosmetics: 0}},
					{id: 'premium', filters: {traits: ['premium']}, limits: {feature_member_cosmetics: 1}},
				]),
			),
		).toBe(true);
		// Off for premium users only.
		expect(
			memberCosmeticsAvailable(
				snapshot([{id: 'premium', filters: {traits: ['premium']}, limits: {feature_member_cosmetics: 0}}]),
			),
		).toBe(true);
	});
});

describe('member cosmetics capability', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	async function sessionReady(): Promise<{disabled_gateway_features?: Array<string>}> {
		const account = await createTestAccount(harness);
		const response = await createBuilder<{data: {disabled_gateway_features?: Array<string>}}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		return response.data;
	}

	async function discovery(): Promise<DiscoveryResponse> {
		return createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
	}

	it('well_known_advertises_member_cosmetics', async () => {
		const response = await discovery();
		expect(response.features.member_cosmetics).toBe(true);
		expect(response.features.presence_activities).toBe(true);
		// The gateway lists member_cosmetics in READY unless the session data turns it off.
		expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
	});

	it('well_known_stops_advertising_when_the_limits_turn_it_off_for_everyone', async () => {
		const admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (rules: LimitConfigSnapshot['rules']) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions: current.limit_config.traitDefinitions, rules}})
				.expect(200)
				.execute();
		};
		const off = current.limit_config.rules.map((rule) => ({
			...rule,
			limits: {...rule.limits, feature_member_cosmetics: 0},
		}));
		await write([...off, {id: 'cosmetics_off', limits: {feature_member_cosmetics: 0}}]);
		try {
			expect((await discovery()).features.member_cosmetics).toBe(false);
			// Personal name banners need member cosmetics, so they go with them.
			expect((await sessionReady()).disabled_gateway_features).toEqual([
				'member_cosmetics',
				'personal_nameplates',
				'flag_banners',
				'nameplate_switches_external',
				'preset_banners',
			]);
		} finally {
			await write(current.limit_config.rules);
		}
		expect((await discovery()).features.member_cosmetics).toBe(true);
	});
});
