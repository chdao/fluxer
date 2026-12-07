// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {GatewayIdentifyFlags} from '@fluxer/constants/src/GatewayConstants';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

interface DiscoveryResponse {
	features: {
		member_cosmetics?: boolean;
		presence_activities?: boolean;
		unread_counts?: boolean;
	};
}

interface SessionData {
	enabled_gateway_features?: Array<string>;
}

describe('unread counts capability', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	async function sessionReady(extra: Record<string, unknown> = {}): Promise<SessionData> {
		const account = await createTestAccount(harness);
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1', ...extra})
			.expect(200)
			.execute();
		return response.data;
	}

	it('well_known_advertises_unread_counts', async () => {
		const response = await createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
		expect(response.features.unread_counts).toBe(true);
		expect(response.features.member_cosmetics).toBe(true);
		expect(response.features.presence_activities).toBe(true);
	});

	it('session_data_opts_in_to_unread_counts_last', async () => {
		// The gateway lists `unread_counts` in READY only when the API's session data names it, so a gateway newer
		// than the API never advertises counts the API cannot give.
		const features = (await sessionReady()).enabled_gateway_features ?? [];
		expect(features.at(-1)).toBe('unread_counts');
	});

	it('session_rpc_accepts_unread_counts_capable', async () => {
		const data = await sessionReady({unread_counts_capable: true});
		expect(data.enabled_gateway_features).toContain('unread_counts');
	});

	it('identify_bit_is_30', () => {
		expect(GatewayIdentifyFlags.UNREAD_COUNTS).toBe(1 << 30);
	});
});
