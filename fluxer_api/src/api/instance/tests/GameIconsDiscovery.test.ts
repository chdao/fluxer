// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, setUserACLs} from '@app/api/auth/tests/AuthTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

interface DiscoveryResponse {
	features: {game_icons?: boolean; member_cosmetics?: boolean; presence_activities?: boolean};
}

describe('game icons capability', () => {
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

	/** Runs `body` with `keys` at 0 in every rule and in one rule matching everyone, then restores the limits. */
	async function withFeaturesOff(
		keys: Array<'feature_game_icons' | 'feature_member_cosmetics'>,
		body: () => Promise<void>,
	): Promise<void> {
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
		const zeros = Object.fromEntries(keys.map((key) => [key, 0]));
		const off = current.limit_config.rules.map((rule) => ({...rule, limits: {...rule.limits, ...zeros}}));
		await write([...off, {id: 'features_off', limits: zeros}]);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules);
		}
	}

	it('well_known_advertises_game_icons', async () => {
		const response = await discovery();
		expect(response.features.game_icons).toBe(true);
		expect(response.features.member_cosmetics).toBe(true);
		expect(response.features.presence_activities).toBe(true);
	});

	it('well_known_stops_advertising_game_icons_when_off_for_everyone', async () => {
		await withFeaturesOff(['feature_game_icons'], async () => {
			const response = await discovery();
			expect(response.features.game_icons).toBe(false);
			expect(response.features.member_cosmetics).toBe(true);
			expect(response.features.presence_activities).toBe(true);
		});
		expect((await discovery()).features.game_icons).toBe(true);
	});

	it('ready_drops_game_icons_when_off_for_everyone', async () => {
		expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
		await withFeaturesOff(['feature_game_icons'], async () => {
			expect((await sessionReady()).disabled_gateway_features).toEqual(['game_icons']);
		});
		await withFeaturesOff(['feature_game_icons', 'feature_member_cosmetics'], async () => {
			expect((await sessionReady()).disabled_gateway_features).toEqual(['member_cosmetics', 'game_icons']);
		});
		await withFeaturesOff(['feature_member_cosmetics'], async () => {
			expect((await sessionReady()).disabled_gateway_features).toEqual(['member_cosmetics']);
		});
		expect((await sessionReady()).disabled_gateway_features).toBeUndefined();
	});
});
