// SPDX-License-Identifier: AGPL-3.0-or-later

import type {AdminAuditCoverageCase} from '@app/api/admin/tests/audit_coverage/AdminAuditCoverage';
import {loadFixture} from '@app/api/cosmetics/tests/fonts/corpus';
import {createGuild} from '@app/api/message/tests/MessageTestUtils';
import type {ApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import type {AdminCosmeticFontResponse, NameplateResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import sharp from 'sharp';
import {expect} from 'vitest';

async function bannerDataUri(): Promise<string> {
	const png = await sharp({create: {width: 640, height: 128, channels: 3, background: {r: 20, g: 120, b: 60}}})
		.png()
		.toBuffer();
	return `data:image/png;base64,${png.toString('base64')}`;
}

function fontBody() {
	return {
		display_name: 'Audit Sans',
		file: `data:font/ttf;base64,${loadFixture('valid.ttf').toString('base64')}`,
		licence: 'OFL-1.1',
		licence_url: 'https://openfontlicense.org',
		attribution: 'Audit authors',
	};
}

async function createInstanceBanner(harness: ApiTestHarness, token: string): Promise<NameplateResponse> {
	return createBuilder<NameplateResponse>(harness, token)
		.post('/admin/cosmetics/nameplates')
		.body({name: 'Audit banner', image: await bannerDataUri()})
		.expect(200)
		.execute();
}

async function createFont(harness: ApiTestHarness, token: string): Promise<AdminCosmeticFontResponse> {
	return createBuilder<AdminCosmeticFontResponse>(harness, token)
		.post('/admin/cosmetics/fonts')
		.body(fontBody())
		.expect(200)
		.execute();
}

export const CosmeticsAdminAuditCases: ReadonlyArray<AdminAuditCoverageCase> = [
	{
		method: 'GET',
		route: '/admin/cosmetics/nameplates',
		async prepare({harness, admin}) {
			await createInstanceBanner(harness, admin.token);
			return {
				request: {path: '/admin/cosmetics/nameplates'},
				expected: {
					action: 'list_cosmetic_nameplates',
					targetType: 'nameplate',
					targetId: '0',
					metadata: {result_count: '1'},
				},
			};
		},
	},
	{
		method: 'POST',
		route: '/admin/cosmetics/nameplates',
		async prepare() {
			return {
				request: {path: '/admin/cosmetics/nameplates', body: {name: 'Audit banner', image: await bannerDataUri()}},
				expected: {
					action: 'create_cosmetic_nameplate',
					targetType: 'nameplate',
					targetId: expect.any(String),
					metadata: {name: 'Audit banner', animated: 'false'},
				},
			};
		},
	},
	{
		method: 'POST',
		route: '/admin/cosmetics/nameplate-stills/backfill',
		async prepare() {
			return {
				request: {path: '/admin/cosmetics/nameplate-stills/backfill'},
				expected: {
					action: 'backfill_nameplate_stills',
					targetType: 'nameplate',
					targetId: '0',
					metadata: {accepted: 'true'},
				},
			};
		},
	},
	{
		method: 'GET',
		route: '/admin/cosmetics/nameplate-stills/backfill',
		async prepare() {
			return {
				request: {path: '/admin/cosmetics/nameplate-stills/backfill'},
				expected: {
					action: 'get_nameplate_stills_backfill',
					targetType: 'nameplate',
					targetId: '0',
					metadata: {state: 'idle'},
				},
			};
		},
	},
	{
		method: 'PATCH',
		route: '/admin/cosmetics/nameplates/:nameplate_id',
		async prepare({harness, admin}) {
			const banner = await createInstanceBanner(harness, admin.token);
			return {
				request: {path: `/admin/cosmetics/nameplates/${banner.id}`, body: {name: 'Renamed banner'}},
				expected: {
					action: 'update_cosmetic_nameplate',
					targetType: 'nameplate',
					targetId: banner.id,
					metadata: {name: 'Renamed banner'},
				},
			};
		},
	},
	{
		method: 'DELETE',
		route: '/admin/cosmetics/nameplates/:nameplate_id',
		async prepare({harness, admin}) {
			const banner = await createInstanceBanner(harness, admin.token);
			return {
				request: {path: `/admin/cosmetics/nameplates/${banner.id}`, expectStatus: 204},
				expected: {
					action: 'delete_cosmetic_nameplate',
					targetType: 'nameplate',
					targetId: banner.id,
					metadata: {},
				},
			};
		},
	},
	{
		method: 'GET',
		route: '/admin/cosmetics/fonts',
		async prepare({harness, admin}) {
			await createFont(harness, admin.token);
			return {
				request: {path: '/admin/cosmetics/fonts'},
				expected: {
					action: 'list_cosmetic_fonts',
					targetType: 'cosmetic_font',
					targetId: '0',
					metadata: {result_count: '1'},
				},
			};
		},
	},
	{
		method: 'POST',
		route: '/admin/cosmetics/fonts',
		async prepare() {
			return {
				request: {path: '/admin/cosmetics/fonts', body: fontBody()},
				expected: {
					action: 'create_cosmetic_font',
					targetType: 'cosmetic_font',
					targetId: expect.any(String),
					metadata: {family: 'Noto Sans', format: 'ttf', licence: 'OFL-1.1'},
				},
			};
		},
	},
	{
		method: 'PATCH',
		route: '/admin/cosmetics/fonts/:font_id',
		async prepare({harness, admin}) {
			const font = await createFont(harness, admin.token);
			return {
				request: {path: `/admin/cosmetics/fonts/${font.id}`, body: {display_name: 'Renamed', available: false}},
				expected: {
					action: 'update_cosmetic_font',
					targetType: 'cosmetic_font',
					targetId: font.id,
					metadata: {fields: 'available,display_name', available: 'false'},
				},
			};
		},
	},
	{
		method: 'DELETE',
		route: '/admin/cosmetics/fonts/:font_id',
		async prepare({harness, admin}) {
			const font = await createFont(harness, admin.token);
			return {
				request: {path: `/admin/cosmetics/fonts/${font.id}`, expectStatus: 204},
				expected: {action: 'delete_cosmetic_font', targetType: 'cosmetic_font', targetId: font.id, metadata: {}},
			};
		},
	},
	{
		method: 'GET',
		route: '/admin/guilds/:guild_id/nameplates',
		async prepare({harness, admin}) {
			const guild = await createGuild(harness, admin.token, 'Audit Banner Guild');
			return {
				request: {path: `/admin/guilds/${guild.id}/nameplates`},
				expected: {
					action: 'list_guild_nameplates',
					targetType: 'guild',
					targetId: guild.id,
					metadata: {result_count: '0'},
				},
			};
		},
	},
	{
		method: 'DELETE',
		route: '/admin/guilds/:guild_id/nameplates/:nameplate_id',
		async prepare({harness, admin}) {
			const guild = await createGuild(harness, admin.token, 'Audit Banner Guild');
			const banner = await createBuilder<NameplateResponse>(harness, admin.token)
				.post(`/guilds/${guild.id}/nameplates`)
				.body({name: 'Community banner', image: await bannerDataUri()})
				.expect(200)
				.execute();
			return {
				request: {path: `/admin/guilds/${guild.id}/nameplates/${banner.id}`, expectStatus: 204},
				expected: {
					action: 'delete_guild_nameplate',
					targetType: 'guild',
					targetId: guild.id,
					metadata: {nameplate_id: banner.id},
				},
			};
		},
	},
];
