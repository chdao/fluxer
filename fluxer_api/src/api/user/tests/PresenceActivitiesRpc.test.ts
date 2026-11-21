// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {ContentBlockedError} from '@fluxer/errors/src/domains/content/ContentBlockedError';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

interface RpcValidateActivitiesResponse {
	type: 'validate_activities';
	data: {activities: Array<{type: number; name: string; started_at?: number}>};
}

interface DiscoveryResponse {
	features: {presence_activities?: boolean};
}

describe('validate_activities RPC', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	beforeEach(async () => {
		await harness.reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	function validate(userId: string, activities: unknown) {
		return createBuilder<RpcValidateActivitiesResponse>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'validate_activities', user_id: userId, activities});
	}

	it('returns the normalised activity and scans its name like a custom status text', async () => {
		const account = await createTestAccount(harness);
		const scan = vi.spyOn(contentModerationService, 'scanText');
		const startedAt = Date.now() - 60_000;
		const result = await validate(account.userId, [{type: 0, name: '  Hades ', started_at: startedAt}])
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(result).toEqual({
			type: 'validate_activities',
			data: {activities: [{type: 0, name: 'Hades', started_at: startedAt}]},
		});
		expect(scan).toHaveBeenCalledWith('Hades', expect.objectContaining({surface: 'profile_field'}));
	});

	it('keeps started_at optional', async () => {
		const account = await createTestAccount(harness);
		const result = await validate(account.userId, [{type: 0, name: 'Hades'}])
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(result.data.activities).toEqual([{type: 0, name: 'Hades'}]);
	});

	it('clamps a start in the near future to now', async () => {
		const account = await createTestAccount(harness);
		const before = Date.now();
		const result = await validate(account.userId, [{type: 0, name: 'Hades', started_at: before + 120_000}])
			.expect(HTTP_STATUS.OK)
			.execute();
		const startedAt = result.data.activities[0]?.started_at ?? 0;
		expect(startedAt).toBeGreaterThanOrEqual(before);
		expect(startedAt).toBeLessThanOrEqual(Date.now());
	});

	it('answers an empty list without a lookup', async () => {
		const account = await createTestAccount(harness);
		const result = await validate(account.userId, []).expect(HTTP_STATUS.OK).execute();
		expect(result.data.activities).toEqual([]);
	});

	it('refuses a name the moderation filter blocks', async () => {
		const account = await createTestAccount(harness);
		vi.spyOn(contentModerationService, 'scanText').mockImplementation(() => {
			throw new ContentBlockedError();
		});
		const {response} = await validate(account.userId, [{type: 0, name: 'Blocked'}]).executeRaw();
		expect(response.status).not.toBe(HTTP_STATUS.OK);
	});

	it('advertises presence_activities in the discovery document', async () => {
		const discovery = await createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
		expect(discovery.features.presence_activities).toBe(true);
	});
});
