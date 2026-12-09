// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

interface DiscoveryResponse {
	features: {
		member_cosmetics?: boolean;
		flag_banners?: boolean;
		preset_banners?: boolean;
	};
}

interface SessionData {
	enabled_gateway_features?: Array<string>;
	disabled_gateway_features?: Array<string>;
}

type FeatureKey = 'feature_preset_banners' | 'feature_member_cosmetics';

describe('preset banners capability', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	async function discovery(): Promise<DiscoveryResponse> {
		return createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
	}

	async function sessionReady(existing?: TestAccount): Promise<SessionData> {
		const account = existing ?? (await createTestAccount(harness));
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		return response.data;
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
	 * Runs `body` with `keys` at 0 in every rule and in one rule matching everyone, then restores the limits. With
	 * `onForTrait`, a last rule raises the keys to 1 again for users with that trait.
	 */
	async function withFeaturesOff(
		keys: Array<FeatureKey>,
		body: () => Promise<void>,
		onForTrait?: string,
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
		const zeros = Object.fromEntries(keys.map((key) => [key, 0]));
		const off = current.limit_config.rules.map((rule) => ({...rule, limits: {...rule.limits, ...zeros}}));
		const ones = Object.fromEntries(keys.map((key) => [key, 1]));
		const traitRule = onForTrait ? [{id: 'presets_on', filters: {traits: [onForTrait]}, limits: ones}] : [];
		const traitDefinitions = onForTrait
			? [...new Set([...current.limit_config.traitDefinitions, onForTrait])]
			: current.limit_config.traitDefinitions;
		await write([...off, {id: 'presets_off', limits: zeros}, ...traitRule], traitDefinitions);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules);
		}
	}

	it('well_known_advertises_preset_banners', async () => {
		const response = await discovery();
		expect(response.features.preset_banners).toBe(true);
		expect(response.features.member_cosmetics).toBe(true);
		expect(response.features.flag_banners).toBe(true);
	});

	it('session_data_opts_in_to_preset_banners_last', async () => {
		// The gateway lists `preset_banners` in READY only when the API's session data names it, so a gateway newer
		// than the API never advertises a field the API ignores.
		const ready = await sessionReady();
		expect(ready.enabled_gateway_features).toEqual([
			'personal_nameplates',
			'flag_banners',
			'guild_tags',
			'nameplate_switches_external',
			'unread_counts',
			'preset_banners',
		]);
		expect(ready.disabled_gateway_features).toBeUndefined();
	});

	it('well_known_advertises_preset_banners_not_when_the_limit_is_zero_everywhere', async () => {
		await withFeaturesOff(['feature_preset_banners'], async () => {
			const response = await discovery();
			expect(response.features.preset_banners).toBe(false);
			// Nothing else goes with it.
			expect(response.features.member_cosmetics).toBe(true);
			expect(response.features.flag_banners).toBe(true);
			const ready = await sessionReady();
			expect(ready.disabled_gateway_features).toEqual(['preset_banners']);
			// The opt-in stays: the gateway removes the name with `disabled_gateway_features`.
			expect(ready.enabled_gateway_features).toContain('preset_banners');
		});
		expect((await discovery()).features.preset_banners).toBe(true);
		expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
	});

	it('well_known_advertises_preset_banners_while_someone_may_wear_one', async () => {
		await withFeaturesOff(
			['feature_preset_banners'],
			async () => {
				expect((await discovery()).features.preset_banners, 'someone may still wear one').toBe(true);
				// Per instance, as flags: a user at 0 still takes their preset off, and their saves say MISSING_PERMISSIONS.
				expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
			},
			'presets',
		);
	});

	it('well_known_advertises_preset_banners_not_without_member_cosmetics', async () => {
		await withFeaturesOff(['feature_member_cosmetics'], async () => {
			const response = await discovery();
			expect(response.features.member_cosmetics).toBe(false);
			expect(response.features.preset_banners).toBe(false);
			expect((await sessionReady()).disabled_gateway_features).toEqual([
				'member_cosmetics',
				'personal_nameplates',
				'flag_banners',
				'nameplate_switches_external',
				'preset_banners',
			]);
		});
		expect((await discovery()).features.preset_banners).toBe(true);
	});
});
