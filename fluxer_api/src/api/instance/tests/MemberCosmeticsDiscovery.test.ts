// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

interface DiscoveryResponse {
	features: {member_cosmetics?: boolean; presence_activities?: boolean};
}

describe('member cosmetics capability', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	it('well_known_advertises_member_cosmetics', async () => {
		const discovery = await createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
		expect(discovery.features.member_cosmetics).toBe(true);
		expect(discovery.features.presence_activities).toBe(true);
	});
});
