// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {CosmeticsCatalogueResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {afterAll, beforeAll, beforeEach, describe, expect, test} from 'vitest';

const COMMUNITY_ID = 1420000000000000500n;

function nameplateRow(overrides: Partial<NameplateRow> = {}): NameplateRow {
	return {
		guild_id: INSTANCE_SCOPE,
		nameplate_id: 1420000000000000101n,
		name: 'Aurora',
		hash: '1f2e3d4c',
		animated: false,
		size_bytes: 20_000,
		creator_id: 1420000000000000900n,
		created_at: new Date('2026-11-25T12:00:00Z'),
		available: true,
		version: 1,
		...overrides,
	};
}

function fontRow(overrides: Partial<CosmeticFontRow> = {}): CosmeticFontRow {
	return {
		scope: INSTANCE_SCOPE,
		font_id: 1420000000000000201n,
		display_name: 'Cosmetics Sans',
		family: 'Cosmetics Sans',
		hash: '9a8b7c6d',
		format: 'ttf',
		size_bytes: 40_000,
		licence: 'OFL-1.1',
		licence_url: 'https://openfontlicense.org',
		attribution: 'The Cosmetics Sans authors',
		created_at: new Date('2026-11-25T12:00:00Z'),
		available: true,
		version: 1,
		...overrides,
	};
}

describe('GET /cosmetics/catalogue', () => {
	let harness: ApiTestHarness;
	let user: TestAccount;
	const nameplates = new NameplateRepository();
	const fonts = new CosmeticFontRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		user = await createTestAccount(harness);
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	function catalogue(token: string) {
		return createBuilder<CosmeticsCatalogueResponse>(harness, token).get('/cosmetics/catalogue');
	}

	test('catalogue_lists_instance_banners_fonts_and_limits', async () => {
		await nameplates.create(nameplateRow());
		await nameplates.create(
			nameplateRow({nameplate_id: 1420000000000000102n, name: 'Ember', hash: 'a_5a6b7c8d', animated: true}),
		);
		// A banner being deleted, and a community's banner, are not in the instance catalogue.
		await nameplates.create(nameplateRow({nameplate_id: 1420000000000000103n, name: 'Leaving', available: false}));
		await nameplates.create(nameplateRow({nameplate_id: 1420000000000000104n, guild_id: COMMUNITY_ID}));
		await nameplates.addWearer(1420000000000000101n, COMMUNITY_ID, BigInt(user.userId));
		await fonts.create(fontRow());
		await fonts.create(
			fontRow({font_id: 1420000000000000202n, display_name: 'Off', family: 'Off Family', available: false}),
		);

		const response = await catalogue(user.token).expect(HTTP_STATUS.OK).execute();

		expect(response.limits).toEqual({max_guild_nameplates: 20, upload_max_bytes: 8_388_608});
		expect(response.nameplates).toEqual([
			{id: '1420000000000000101', guild_id: null, name: 'Aurora', asset: '1f2e3d4c', animated: false},
			{id: '1420000000000000102', guild_id: null, name: 'Ember', asset: 'a_5a6b7c8d', animated: true},
		]);
		for (const banner of response.nameplates) {
			expect(banner).not.toHaveProperty('worn_by');
			expect(banner).not.toHaveProperty('user');
		}
		expect(response.fonts).toEqual([
			{
				id: '1420000000000000201',
				display_name: 'Cosmetics Sans',
				family: 'Cosmetics Sans',
				asset: '9a8b7c6d',
				format: 'ttf',
				licence: 'OFL-1.1',
				licence_url: 'https://openfontlicense.org',
				attribution: 'The Cosmetics Sans authors',
			},
		]);
	});

	test('empty_catalogue_still_has_limits', async () => {
		const response = await catalogue(user.token).expect(HTTP_STATUS.OK).execute();
		expect(response).toEqual({
			nameplates: [],
			fonts: [],
			limits: {max_guild_nameplates: 20, upload_max_bytes: 8_388_608},
			// Personal preset banners (PersonalPresets.test.ts): none owned.
			personal_presets: [],
		});
	});

	test('catalogue_needs_a_login', async () => {
		await createBuilderWithoutAuth(harness).get('/cosmetics/catalogue').expect(HTTP_STATUS.UNAUTHORIZED).execute();
	});
});
