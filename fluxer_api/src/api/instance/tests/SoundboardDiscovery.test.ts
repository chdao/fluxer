// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {parseInstanceDiscoveryDocument} from '@fluxer/instance_bootstrap/src/Discovery';
import type {WellKnownFluxerResponse} from '@fluxer/schema/src/domains/instance/InstanceSchemas';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

describe('soundboard in the discovery document', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	beforeEach(async () => {
		await harness.reset();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	it('well_known_advertises_soundboard', async () => {
		const discovery = await createBuilderWithoutAuth<WellKnownFluxerResponse>(harness)
			.get('/.well-known/fluxer')
			.execute();
		expect(discovery.features.soundboard).toBe(true);
		expect(discovery.features.presence_activities).toBe(true);
	});

	it('keeps the soundboard flag when a client parses the document', () => {
		const document = parseInstanceDiscoveryDocument({
			api_code_version: 1,
			endpoints: {api: 'https://chat.example.com/api', gateway: 'wss://chat.example.com/gateway'},
			features: {soundboard: true},
		});
		expect(document.features?.soundboard).toBe(true);
	});
});
