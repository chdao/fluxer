// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The API's half of the personal banner fixtures that no other API test reads
 * (`packages/constants/fixtures/personal_nameplates/README.md`):
 * - `storage_key.txt`, the key of a personal banner's picture, which the media proxy's
 *   `personal_banner_key_parses_as_nameplate` (`fluxer_media_proxy/src/server/asset_path.rs`) reads as a nameplate
 *   key. Pinned here against `personalStorageKey` and the key a real upload stores, so neither side can change the
 *   key's shape alone.
 * - `my_nameplates.json`, a `GET /users/@me/nameplates` answer, which the client vendors: pinned here against the
 *   answer the route gives, key for key and type for type.
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {Config} from '@app/api/Config';
import {personalStorageKey} from '@app/api/cosmetics/PersonalRetirement';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {NAMEPLATE_HEIGHT, NAMEPLATE_WIDTH} from '@fluxer/constants/src/CosmeticsConstants';
import type {
	PersonalNameplateListResponse,
	PersonalNameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, describe, expect, test, vi} from 'vitest';

const FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/personal_nameplates');
/** The banner `storage_key.txt` and `member_with_personal.json` name. */
const FIXTURE_ID = '1445000000000000001';
const FIXTURE_ASSET = 'a_5d41402a';

function fixtureText(name: string): string {
	return readFileSync(resolve(FIXTURES, name), 'utf8');
}

/** Each key of `value` with the JSON type of its value, nested objects and array entries included. */
function shapeOf(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(shapeOf);
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, entry]) => [key, shapeOf(entry)]),
		);
	}
	return value === null ? 'null' : typeof value;
}

async function still(colour: readonly [number, number, number]): Promise<string> {
	const png = await sharp({
		create: {
			width: NAMEPLATE_WIDTH,
			height: NAMEPLATE_HEIGHT,
			channels: 3,
			background: {r: colour[0], g: colour[1], b: colour[2]},
		},
	})
		.png()
		.toBuffer();
	return `data:image/png;base64,${png.toString('base64')}`;
}

describe('Personal banner fixtures: the API side', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	test('storage_key_matches_the_key_the_api_writes', async () => {
		const key = fixtureText('storage_key.txt').trimEnd();
		// The key function, on the fixture's own banner (its animated asset: the key drops the `a_`).
		expect(personalStorageKey(BigInt(FIXTURE_ID), FIXTURE_ASSET)).toBe(key);

		// And the key a real upload stores, in the fixture's shape with this banner's id and digest.
		await harness.reset();
		const account = await createTestAccount(harness);
		await ensureSessionStarted(harness, account.token);
		const uploads: Array<{bucket: string; key: string}> = [];
		const uploadObject = harness.storageService.uploadObject.bind(harness.storageService);
		vi.spyOn(harness.storageService, 'uploadObject').mockImplementation(async (params) => {
			uploads.push({bucket: params.bucket, key: params.key});
			return uploadObject(params);
		});
		const banner = await createBuilder<PersonalNameplateResponse>(harness, account.token)
			.post('/users/@me/nameplates')
			.body({image: await still([200, 40, 90])})
			.expect(HTTP_STATUS.OK)
			.execute();
		const digest = banner.asset.replace(/^a_/, '');
		const expected = key.replace(FIXTURE_ID, banner.id).replace(FIXTURE_ASSET.replace(/^a_/, ''), digest);
		expect(expected).not.toBe(key);
		expect(uploads).toEqual([{bucket: Config.s3.buckets.cdn, key: expected}]);
		expect(personalStorageKey(BigInt(banner.id), banner.asset)).toBe(expected);
	});

	test('my_nameplates_matches_the_list_route', async () => {
		const expected = JSON.parse(fixtureText('my_nameplates.json')) as PersonalNameplateListResponse;
		await harness.reset();
		const account = await createTestAccount(harness);
		await ensureSessionStarted(harness, account.token);
		const restore = await setLimitOverride(harness, {max_personal_nameplates: expected.limits.max_personal_nameplates});
		try {
			for (const colour of [
				[200, 40, 90],
				[30, 60, 220],
			] as const) {
				await createBuilder(harness, account.token)
					.post('/users/@me/nameplates')
					.body({image: await still(colour)})
					.expect(HTTP_STATUS.OK)
					.execute();
			}
			const listed = await createBuilder<PersonalNameplateListResponse>(harness, account.token)
				.get('/users/@me/nameplates')
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(listed.nameplates).toHaveLength(expected.nameplates.length);
			// Key for key and type for type: what the route answers is what the fixture (and the client) holds.
			expect(shapeOf(listed)).toEqual(shapeOf(expected));
			expect(listed.limits).toEqual(expected.limits);
			expect(listed.nameplates.map((entry) => entry.slot)).toEqual(expected.nameplates.map((entry) => entry.slot));
		} finally {
			await restore();
		}
	});
});
