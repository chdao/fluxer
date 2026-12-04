// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import {createAdminWithAcls} from '@app/api/admin/tests/AdminTestUtils';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {Config} from '@app/api/Config';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {setInjectedFontSanitizer} from '@app/api/cosmetics/FontSanitizer';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {loadFixture, withTablePatched} from '@app/api/cosmetics/tests/fonts/corpus';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {createNameplateStillsBackfill, getAdminRepository} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {RecordingWorkerService} from '@app/api/test/RecordingWorkerService';
import {createTestWorkerHelpers, SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {INSTANCE_SCOPE, MAX_INSTANCE_FONTS, MAX_INSTANCE_NAMEPLATES} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import type {
	AdminCosmeticFontResponse,
	AdminNameplateStillsBackfillProgress,
	AdminNameplateStillsBackfillTriggerResponse,
	CosmeticsCatalogueResponse,
	NameplateListResponse,
	NameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const TTF = loadFixture('valid.ttf');
const OTF = loadFixture('valid.otf');
const MISSING_ID = '1420000000000009999';
const ALL_ACLS = [
	AdminACLs.COSMETICS_LIST,
	AdminACLs.COSMETICS_CREATE,
	AdminACLs.COSMETICS_UPDATE,
	AdminACLs.COSMETICS_DELETE,
	AdminACLs.ASSET_PURGE,
];

interface ValidationBody {
	code: string;
	errors?: Array<{path: string; code: string; message: string}>;
}

function fontDataUri(bytes: Buffer, mime = 'font/ttf'): string {
	return `data:${mime};base64,${bytes.toString('base64')}`;
}

function fontBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		display_name: 'Noto Sans',
		file: fontDataUri(TTF),
		licence: 'OFL-1.1',
		licence_url: 'https://openfontlicense.org',
		attribution: 'The Noto Project Authors',
		...overrides,
	};
}

function md5Short(bytes: Buffer): string {
	return crypto.createHash('md5').update(bytes).digest('hex').slice(0, 8);
}

function fontRow(index: number, overrides: Partial<CosmeticFontRow> = {}): CosmeticFontRow {
	return {
		scope: INSTANCE_SCOPE,
		font_id: 1420000000000000300n + BigInt(index),
		display_name: `Seed ${index}`,
		family: `Seed Family ${index}`,
		hash: '9a8b7c6d',
		format: 'ttf',
		size_bytes: 40_000,
		licence: 'OFL-1.1',
		licence_url: 'https://openfontlicense.org',
		attribution: 'Seed authors',
		created_at: new Date('2026-11-25T12:00:00Z'),
		available: true,
		version: 1,
		...overrides,
	};
}

function nameplateRow(index: number, overrides: Partial<NameplateRow> = {}): NameplateRow {
	return {
		guild_id: INSTANCE_SCOPE,
		nameplate_id: 1420000000000100000n + BigInt(index),
		name: `Seed ${index}`,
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

describe('Admin cosmetics routes', () => {
	let harness: ApiTestHarness;
	let admin: TestAccount;
	let bannerDataUri = '';
	const nameplates = new NameplateRepository();
	const fonts = new CosmeticFontRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
		const png = await sharp({create: {width: 640, height: 128, channels: 3, background: {r: 200, g: 60, b: 30}}})
			.png()
			.toBuffer();
		bannerDataUri = `data:image/png;base64,${png.toString('base64')}`;
	});

	beforeEach(async () => {
		await harness.reset();
		// Clearing jobs run inline, as the worker would run them.
		setInjectedWorkerService(new SyncTaskWorkerService({clearNameplateWearers}));
		admin = await createAdminWithAcls(harness, ALL_ACLS);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	async function member(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	function createInstanceBanner(token = admin.token, name = 'Aurora') {
		return createBuilder<NameplateResponse>(harness, token)
			.post('/admin/cosmetics/nameplates')
			.body({name, image: bannerDataUri});
	}

	function createFont(body: Record<string, unknown> = fontBody(), token = admin.token) {
		return createBuilder<AdminCosmeticFontResponse>(harness, token).post('/admin/cosmetics/fonts').body(body);
	}

	function catalogue(token: string) {
		return createBuilder<CosmeticsCatalogueResponse>(harness, token)
			.get('/cosmetics/catalogue')
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function wear(account: TestAccount, guild: GuildResponse, body: Record<string, string | null>) {
		return createBuilder<GuildMemberResponse>(harness, account.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function memberOf(account: TestAccount, guild: GuildResponse): Promise<GuildMemberResponse> {
		return createBuilder<GuildMemberResponse>(harness, account.token)
			.get(`/guilds/${guild.id}/members/${account.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function expectValidation(
		builder: ReturnType<typeof createBuilder<unknown>>,
		path: string,
		code: string,
	): Promise<ValidationBody> {
		const body = (await builder
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute()) as ValidationBody;
		expect(body.errors).toEqual([expect.objectContaining({path, code})]);
		return body;
	}

	test('limit_config_lists_the_member_cosmetics_rate_limits_with_their_defaults', async () => {
		const viewer = await createAdminWithAcls(harness, [AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW]);
		const response = await createBuilder<{
			defaults: Record<string, Record<string, number>>;
			metadata: Record<string, {label: string; description: string; category: string; scope: string; unit?: string}>;
			limit_keys: Array<string>;
		}>(harness, viewer.token)
			.get('/admin/limit-config')
			.expect(HTTP_STATUS.OK)
			.execute();
		for (const [key, value] of [
			['member_cosmetics_everywhere_per_minute', 3],
			['member_cosmetics_saves_per_minute', 10],
		] as const) {
			expect(response.limit_keys).toContain(key);
			expect(response.metadata[key]).toMatchObject({
				category: response.metadata.max_guild_nameplates!.category,
				scope: 'user',
				unit: 'count',
			});
			expect(response.metadata[key]!.label.length).toBeGreaterThan(0);
			expect(response.metadata[key]!.description.length).toBeGreaterThan(0);
			expect(response.defaults.default?.[key]).toBe(value);
		}
	});

	test('instance_banner_create_rename_delete', async () => {
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const created = await createInstanceBanner().expect(HTTP_STATUS.OK).execute();
		expect(created).toMatchObject({guild_id: null, name: 'Aurora', animated: false, worn_by: 0});
		expect(created.user?.id).toBe(admin.userId);
		expect(created.asset).toMatch(/^[0-9a-f]{8}$/);
		const key = `nameplates/${created.id}/${created.asset}`;
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(true);

		const renamed = await createBuilder<NameplateResponse>(harness, admin.token)
			.patch(`/admin/cosmetics/nameplates/${created.id}`)
			.body({name: 'Borealis'})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(renamed).toMatchObject({id: created.id, name: 'Borealis', asset: created.asset, guild_id: null});

		const listed = await createBuilder<NameplateListResponse>(harness, admin.token)
			.get('/admin/cosmetics/nameplates')
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(listed.map((banner) => [banner.id, banner.name, banner.worn_by])).toEqual([[created.id, 'Borealis', 0]]);
		const viewer = await member();
		expect((await catalogue(viewer.token)).nameplates.map((banner) => banner.name)).toEqual(['Borealis']);

		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/nameplates/${created.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect((await catalogue(viewer.token)).nameplates).toEqual([]);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(false);
		expect(await nameplates.getById(BigInt(created.id))).toBeNull();
		// The instance catalogue has no event (spec 5.5).
		expect(dispatchGuild.mock.calls.filter(([call]) => call.event === 'GUILD_NAMEPLATES_UPDATE')).toEqual([]);

		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/nameplates/${created.id}`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await createBuilder(harness, admin.token)
			.patch(`/admin/cosmetics/nameplates/${MISSING_ID}`)
			.body({name: 'Nothing'})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
	});

	test('deleting_an_instance_banner_clears_its_wearers', async () => {
		const created = await createInstanceBanner().expect(HTTP_STATUS.OK).execute();
		const wearer = await member();
		const guild = await createGuild(harness, wearer.token, 'Wearing Guild');
		const worn = await wear(wearer, guild, {nameplate_id: created.id});
		expect(worn.cosmetics?.nameplate?.id).toBe(created.id);

		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/nameplates/${created.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect((await memberOf(wearer, guild)).cosmetics).toBeUndefined();
		expect(await nameplates.listWearers(BigInt(created.id))).toEqual([]);
	});

	test('instance_banner_upload_refuses_an_unusable_image_without_advertising_animated_apng', async () => {
		const tiny = await sharp({create: {width: 100, height: 20, channels: 3, background: {r: 0, g: 0, b: 0}}})
			.png()
			.toBuffer();
		const body = await expectValidation(
			createBuilder(harness, admin.token)
				.post('/admin/cosmetics/nameplates')
				.body({name: 'Tiny', image: `data:image/png;base64,${tiny.toString('base64')}`}),
			'image',
			ValidationErrorCodes.INVALID_IMAGE_FORMAT,
		);
		const message = body.errors?.[0]?.message ?? '';
		expect(message).toContain('gif');
		expect(message).not.toContain('apng');
	});

	test('admin_routes_need_their_acl', async () => {
		const routes: Array<{method: string; path: string; acl: string; body?: unknown}> = [
			{method: 'GET', path: '/admin/cosmetics/nameplates', acl: AdminACLs.COSMETICS_LIST},
			{method: 'POST', path: '/admin/cosmetics/nameplates', acl: AdminACLs.COSMETICS_CREATE, body: {name: 'A'}},
			{
				method: 'PATCH',
				path: `/admin/cosmetics/nameplates/${MISSING_ID}`,
				acl: AdminACLs.COSMETICS_UPDATE,
				body: {name: 'Renamed'},
			},
			{method: 'DELETE', path: `/admin/cosmetics/nameplates/${MISSING_ID}`, acl: AdminACLs.COSMETICS_DELETE},
			{method: 'GET', path: '/admin/cosmetics/fonts', acl: AdminACLs.COSMETICS_LIST},
			{method: 'POST', path: '/admin/cosmetics/fonts', acl: AdminACLs.COSMETICS_CREATE, body: {}},
			{
				method: 'PATCH',
				path: `/admin/cosmetics/fonts/${MISSING_ID}`,
				acl: AdminACLs.COSMETICS_UPDATE,
				body: {display_name: 'Renamed'},
			},
			{method: 'DELETE', path: `/admin/cosmetics/fonts/${MISSING_ID}`, acl: AdminACLs.COSMETICS_DELETE},
			{method: 'GET', path: `/admin/guilds/${MISSING_ID}/nameplates`, acl: AdminACLs.ASSET_PURGE},
			{method: 'DELETE', path: `/admin/guilds/${MISSING_ID}/nameplates/${MISSING_ID}`, acl: AdminACLs.ASSET_PURGE},
		];
		const only = new Map<string, TestAccount>();
		const allBut = new Map<string, TestAccount>();
		for (const acl of ALL_ACLS) {
			only.set(acl, await createAdminWithAcls(harness, [acl]));
			allBut.set(
				acl,
				await createAdminWithAcls(
					harness,
					ALL_ACLS.filter((other) => other !== acl),
				),
			);
		}
		// Every cosmetics ACL, but not admin:authenticate.
		const notAdmin = await setUserACLs(harness, await createTestAccount(harness), ALL_ACLS);

		for (const route of routes) {
			const label = `${route.method} ${route.path}`;
			const send = async (account: TestAccount) => {
				const response = await harness.requestJson({
					path: route.path,
					method: route.method,
					body: route.body,
					headers: {Authorization: account.token},
				});
				const text = await response.text();
				return {status: response.status, code: text ? (JSON.parse(text) as {code?: string}).code : undefined};
			};
			expect(await send(allBut.get(route.acl)!), label).toEqual({
				status: HTTP_STATUS.FORBIDDEN,
				code: APIErrorCodes.MISSING_ACL,
			});
			expect(await send(notAdmin), label).toEqual({
				status: HTTP_STATUS.FORBIDDEN,
				code: APIErrorCodes.MISSING_PERMISSIONS,
			});
			const allowed = await send(only.get(route.acl)!);
			expect(allowed.status, label).not.toBe(HTTP_STATUS.FORBIDDEN);
			expect(allowed.status, label).not.toBe(HTTP_STATUS.UNAUTHORIZED);
		}
	});

	test('session_token_with_admin_authenticate_works', async () => {
		// `setUserACLs` logs in again, so this is a user session token, not an admin API key.
		const lister = await createAdminWithAcls(harness, [AdminACLs.COSMETICS_LIST]);
		expect(lister.token.startsWith('Admin ')).toBe(false);
		await createInstanceBanner().expect(HTTP_STATUS.OK).execute();
		const listed = await createBuilder<NameplateListResponse>(harness, lister.token)
			.get('/admin/cosmetics/nameplates')
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(listed).toHaveLength(1);
		await createBuilder(harness, lister.token).get('/admin/cosmetics/fonts').expect(HTTP_STATUS.OK).execute();
	});

	test('admin_writes_are_recorded', async () => {
		const owner = await member();
		const guild = await createGuild(harness, owner.token, 'Audited Guild');
		const communityBanner = await createBuilder<NameplateResponse>(harness, owner.token)
			.post(`/guilds/${guild.id}/nameplates`)
			.body({name: 'Community', image: bannerDataUri})
			.expect(HTTP_STATUS.OK)
			.execute();
		const before = new Set((await getAdminRepository().listAllAuditLogsPaginated(100000)).map((log) => log.logId));

		const banner = await createInstanceBanner().expect(HTTP_STATUS.OK).execute();
		await createBuilder(harness, admin.token)
			.patch(`/admin/cosmetics/nameplates/${banner.id}`)
			.body({name: 'Renamed'})
			.expect(HTTP_STATUS.OK)
			.execute();
		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		const font = await createFont().expect(HTTP_STATUS.OK).execute();
		await createBuilder(harness, admin.token)
			.patch(`/admin/cosmetics/fonts/${font.id}`)
			.body({display_name: 'Renamed'})
			.expect(HTTP_STATUS.OK)
			.execute();
		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/fonts/${font.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await createBuilder(harness, admin.token)
			.delete(`/admin/guilds/${guild.id}/nameplates/${communityBanner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();

		const recorded = (await getAdminRepository().listAllAuditLogsPaginated(100000))
			.filter((log) => !before.has(log.logId))
			.map((log) => ({
				action: log.action,
				targetType: log.targetType,
				targetId: log.targetId.toString(),
				adminUserId: log.adminUserId.toString(),
			}));
		const write = (action: string, targetType: string, targetId: string) => ({
			action,
			targetType,
			targetId,
			adminUserId: admin.userId,
		});
		expect(recorded).toEqual(
			expect.arrayContaining([
				write('create_cosmetic_nameplate', 'nameplate', banner.id),
				write('update_cosmetic_nameplate', 'nameplate', banner.id),
				write('delete_cosmetic_nameplate', 'nameplate', banner.id),
				write('create_cosmetic_font', 'cosmetic_font', font.id),
				write('update_cosmetic_font', 'cosmetic_font', font.id),
				write('delete_cosmetic_font', 'cosmetic_font', font.id),
				write('delete_guild_nameplate', 'guild', guild.id),
			]),
		);
	});

	test('two_hundred_first_instance_banner_is_refused', async () => {
		for (let index = 0; index < MAX_INSTANCE_NAMEPLATES - 1; index++) {
			await nameplates.create(nameplateRow(index));
		}
		// One being deleted does not count.
		await nameplates.create(nameplateRow(MAX_INSTANCE_NAMEPLATES, {available: false}));
		await createInstanceBanner(admin.token, 'Two hundred').expect(HTTP_STATUS.OK).execute();
		await createInstanceBanner(admin.token, 'One too many')
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.MAX_GUILD_NAMEPLATES)
			.execute();
	});

	test('twenty_fifth_font_is_max_instance_fonts', async () => {
		for (let index = 0; index < MAX_INSTANCE_FONTS - 1; index++) {
			await fonts.create(fontRow(index));
		}
		await createFont().expect(HTTP_STATUS.OK).execute();
		await createFont(fontBody({display_name: 'Noto Sans CFF', file: fontDataUri(OTF, 'font/otf')}))
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.MAX_INSTANCE_FONTS)
			.execute();
	});

	test('font_upload_runs_the_validator_with_existing_families', async () => {
		await fonts.create(fontRow(0, {family: 'Noto Sans', available: false}));
		await expectValidation(createFont(), 'file', ValidationErrorCodes.FONT_DUPLICATE_FAMILY);
		const woff = Buffer.concat([Buffer.from('wOFF'), TTF.subarray(4)]);
		await expectValidation(
			createFont(fontBody({file: fontDataUri(woff)})),
			'file',
			ValidationErrorCodes.FONT_BAD_MAGIC,
		);
		const otf = await createFont(fontBody({display_name: 'Noto CFF', file: fontDataUri(OTF, 'font/otf')}))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(otf.family).toBe('Noto Sans CFF');
		// The family just stored is now an existing family too.
		await expectValidation(
			createFont(fontBody({file: fontDataUri(OTF, 'font/otf')})),
			'file',
			ValidationErrorCodes.FONT_DUPLICATE_FAMILY,
		);
		expect(await fonts.list()).toHaveLength(2);
	});

	test('font_upload_needs_licence_url_attribution', async () => {
		for (const field of ['licence', 'licence_url', 'attribution']) {
			await expectValidation(
				createFont(fontBody({[field]: undefined})),
				field,
				ValidationErrorCodes.FONT_LICENCE_REQUIRED,
			);
			await expectValidation(createFont(fontBody({[field]: '   '})), field, ValidationErrorCodes.FONT_LICENCE_REQUIRED);
		}
		for (const url of ['not a url', 'ftp://example.com/licence', 'javascript:alert(1)']) {
			await expectValidation(
				createFont(fontBody({licence_url: url})),
				'licence_url',
				ValidationErrorCodes.INVALID_URL_FORMAT,
			);
		}
		expect(await fonts.list()).toEqual([]);
	});

	test('font_stored_verbatim_as_ttf_or_otf', async () => {
		const ttf = await createFont().expect(HTTP_STATUS.OK).execute();
		const otf = await createFont(fontBody({display_name: 'Noto CFF', file: fontDataUri(OTF, 'font/otf')}))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(ttf).toEqual({
			id: expect.any(String),
			display_name: 'Noto Sans',
			family: 'Noto Sans',
			asset: md5Short(TTF),
			format: 'ttf',
			licence: 'OFL-1.1',
			licence_url: 'https://openfontlicense.org',
			attribution: 'The Noto Project Authors',
			available: true,
		});
		expect(otf).toMatchObject({family: 'Noto Sans CFF', format: 'otf', asset: md5Short(OTF)});
		for (const [font, bytes, type] of [
			[ttf, TTF, 'font/ttf'],
			[otf, OTF, 'font/otf'],
		] as const) {
			const key = `cosmetic-fonts/${font.id}/${font.asset}.${font.format}`;
			expect(Buffer.from(await harness.storageService.readObject(Config.s3.buckets.cdn, key)).equals(bytes)).toBe(true);
			expect((await harness.storageService.getObjectMetadata(Config.s3.buckets.cdn, key))?.contentType).toBe(type);
		}
		const viewer = await member();
		const listed = (await catalogue(viewer.token)).fonts;
		expect(listed.map((font) => [font.id, font.family])).toEqual([
			[ttf.id, 'Noto Sans'],
			[otf.id, 'Noto Sans CFF'],
		]);
		expect(listed[0]).not.toHaveProperty('available');
	});

	test('font_upload_stores_the_sanitised_file', async () => {
		// Stands in for ots-sanitize's rebuilt file: a different file that still passes the rules.
		const sanitised = withTablePatched(TTF, 'head', (data) => data.writeUInt32BE(0x12345678, 8));
		const seen: Array<Buffer> = [];
		setInjectedFontSanitizer(async (bytes) => {
			seen.push(bytes);
			return {ok: true, bytes: sanitised};
		});
		const font = await createFont().expect(HTTP_STATUS.OK).execute();
		expect(seen).toHaveLength(1);
		expect(seen[0]!.equals(TTF)).toBe(true);
		expect(font).toMatchObject({family: 'Noto Sans', format: 'ttf', asset: md5Short(sanitised)});
		const key = `cosmetic-fonts/${font.id}/${font.asset}.ttf`;
		expect(Buffer.from(await harness.storageService.readObject(Config.s3.buckets.cdn, key)).equals(sanitised)).toBe(
			true,
		);
		expect((await fonts.list())[0]).toMatchObject({size_bytes: sanitised.length, hash: md5Short(sanitised)});
	});

	test('font_refused_by_the_sanitiser_is_font_sanitizer_rejected', async () => {
		let calls = 0;
		setInjectedFontSanitizer(async () => {
			calls++;
			return {ok: false, detail: 'ERROR: glyf: bad outline'};
		});
		await expectValidation(createFont(), 'file', ValidationErrorCodes.FONT_SANITIZER_REJECTED);
		expect(calls).toBe(1);
		// The sfnt rules are checked first: a file they refuse never reaches the sanitiser.
		const woff = Buffer.concat([Buffer.from('wOFF'), TTF.subarray(4)]);
		await expectValidation(
			createFont(fontBody({file: fontDataUri(woff)})),
			'file',
			ValidationErrorCodes.FONT_BAD_MAGIC,
		);
		expect(calls).toBe(1);
		expect(await fonts.list()).toEqual([]);
	});

	test('sanitised_file_is_checked_against_the_rules_again', async () => {
		setInjectedFontSanitizer(async (bytes) => ({
			ok: true,
			bytes: Buffer.concat([Buffer.from('wOFF'), bytes.subarray(4)]),
		}));
		await expectValidation(createFont(), 'file', ValidationErrorCodes.FONT_BAD_MAGIC);
		expect(await fonts.list()).toEqual([]);
	});

	test('font_patch_changes_metadata_only', async () => {
		const font = await createFont().expect(HTTP_STATUS.OK).execute();
		const patched = await createBuilder<AdminCosmeticFontResponse>(harness, admin.token)
			.patch(`/admin/cosmetics/fonts/${font.id}`)
			.body({
				display_name: 'Noto Renamed',
				licence: 'Apache-2.0',
				licence_url: 'https://www.apache.org/licenses/LICENSE-2.0',
				attribution: 'Someone else',
			})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(patched).toEqual({
			...font,
			display_name: 'Noto Renamed',
			licence: 'Apache-2.0',
			licence_url: 'https://www.apache.org/licenses/LICENSE-2.0',
			attribution: 'Someone else',
		});
		for (const body of [{file: fontDataUri(OTF)}, {family: 'Other'}, {format: 'otf'}, {asset: '00000000'}]) {
			await createBuilder(harness, admin.token)
				.patch(`/admin/cosmetics/fonts/${font.id}`)
				.body(body)
				.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
				.execute();
		}
		await createBuilder(harness, admin.token)
			.patch(`/admin/cosmetics/fonts/${MISSING_ID}`)
			.body({display_name: 'Nothing'})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_COSMETIC_FONT)
			.execute();
		expect(await fonts.get(BigInt(MISSING_ID))).toBeNull();
	});

	test('disabling_a_font_hides_it_at_once_in_this_process', async () => {
		const font = await createFont().expect(HTTP_STATUS.OK).execute();
		const wearer = await member();
		const guild = await createGuild(harness, wearer.token, 'Font Guild');
		const worn = await wear(wearer, guild, {name_font_id: font.id});
		expect(worn.cosmetics?.name_font).toEqual({id: font.id, asset: font.asset, format: 'ttf', family: 'Noto Sans'});
		// Reading the member caches the font row in this process.
		expect((await memberOf(wearer, guild)).cosmetics?.name_font?.id).toBe(font.id);

		const disabled = await createBuilder<AdminCosmeticFontResponse>(harness, admin.token)
			.patch(`/admin/cosmetics/fonts/${font.id}`)
			.body({available: false})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(disabled.available).toBe(false);
		expect((await memberOf(wearer, guild)).cosmetics).toBeUndefined();
		expect((await catalogue(wearer.token)).fonts).toEqual([]);
		const adminList = await createBuilder<Array<AdminCosmeticFontResponse>>(harness, admin.token)
			.get('/admin/cosmetics/fonts')
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(adminList.map((entry) => [entry.id, entry.available])).toEqual([[font.id, false]]);
	});

	test('stills_backfill_route_backfills_every_scope_through_the_real_tables', async () => {
		const frame = (value: number) => Buffer.alloc(640 * 128 * 3, value);
		const gif = await sharp(Buffer.concat([frame(30), frame(220)]), {
			raw: {width: 640, height: 256, channels: 3, pageHeight: 128},
		})
			.gif({delay: [100, 100], loop: 0})
			.toBuffer();
		const animatedUri = `data:image/gif;base64,${gif.toString('base64')}`;
		const instance = await createBuilder<NameplateResponse>(harness, admin.token)
			.post('/admin/cosmetics/nameplates')
			.body({name: 'Old instance', image: animatedUri})
			.expect(HTTP_STATUS.OK)
			.execute();
		const owner = await member();
		const guild = await createGuild(harness, owner.token, 'Old banners');
		const community = await createBuilder<NameplateResponse>(harness, owner.token)
			.post(`/guilds/${guild.id}/nameplates`)
			.body({name: 'Old community', image: animatedUri})
			.expect(HTTP_STATUS.OK)
			.execute();
		const personal = await createBuilder<{id: string; asset: string}>(harness, owner.token)
			.post('/users/@me/nameplates')
			.body({image: animatedUri})
			.expect(HTTP_STATUS.OK)
			.execute();
		const stillKey = (banner: {id: string; asset: string}) =>
			`nameplate-stills/${banner.id}/${banner.asset.replace(/^a_/, '')}`;
		// As if they were stored before banners kept stills.
		for (const banner of [instance, community, personal]) {
			await harness.storageService.deleteObject(Config.s3.buckets.cdn, stillKey(banner));
			expect(harness.storageService.hasObject(Config.s3.buckets.cdn, stillKey(banner))).toBe(false);
		}

		const recording = new RecordingWorkerService();
		setInjectedWorkerService(recording);
		const progress = () =>
			createBuilder<AdminNameplateStillsBackfillProgress>(harness, admin.token)
				.get('/admin/cosmetics/nameplate-stills/backfill')
				.expect(HTTP_STATUS.OK)
				.execute();
		expect(await progress()).toMatchObject({state: 'idle', total: 0});
		const trigger = () =>
			createBuilder<AdminNameplateStillsBackfillTriggerResponse>(harness, admin.token)
				.post('/admin/cosmetics/nameplate-stills/backfill')
				.expect(HTTP_STATUS.OK)
				.execute();
		expect(await trigger()).toMatchObject({accepted: true, progress: {state: 'running'}});
		expect(await trigger()).toMatchObject({accepted: false});
		const backfill = createNameplateStillsBackfill();
		for (let guard = 0; guard < 50; guard++) {
			const job = recording.jobs.shift();
			if (!job) break;
			expect(job.taskType).toBe('backfillNameplateStills');
			await backfill.runPage(String(job.payload.run_id));
		}
		for (const banner of [instance, community, personal]) {
			expect(harness.storageService.hasObject(Config.s3.buckets.cdn, stillKey(banner))).toBe(true);
		}
		expect(await progress()).toMatchObject({state: 'done', total: 3, done: 3, skipped: 0, failed: 0});
		// Only an admin with the cosmetics permissions may call them.
		const user = await member();
		await createBuilder(harness, user.token)
			.post('/admin/cosmetics/nameplate-stills/backfill')
			.expect(HTTP_STATUS.FORBIDDEN)
			.execute();
	});

	test('font_delete_enqueues_clear', async () => {
		const font = await createFont().expect(HTTP_STATUS.OK).execute();
		const recording = new RecordingWorkerService();
		setInjectedWorkerService(recording);
		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/fonts/${font.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect(recording.byTask('clearNameplateWearers').map((job) => job.payload)).toEqual([
			{kind: 'font_deleted', fontId: font.id},
		]);
		// Until its job has run, the font is hidden but not gone: a second delete queues the job again.
		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/fonts/${font.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect(recording.byTask('clearNameplateWearers')).toHaveLength(2);
		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/fonts/1420000000000009999`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_COSMETIC_FONT)
			.execute();
	});

	test('a_deleted_font_file_outlives_every_process_cache_of_it_as_available', async () => {
		const font = await createFont().expect(HTTP_STATUS.OK).execute();
		const key = `cosmetic-fonts/${font.id}/${font.asset}.ttf`;
		const recording = new RecordingWorkerService();
		setInjectedWorkerService(recording);
		const before = Date.now();
		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/fonts/${font.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// Other API processes may serve the row as available from their cache for up to 10 s: the file and the
		// row stay until the job runs, and the job is not run before those caches have expired.
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(true);
		expect((await fonts.get(BigInt(font.id)))?.available).toBe(false);
		const [job] = recording.byTask('clearNameplateWearers');
		expect(job?.options?.runAt?.getTime()).toBeGreaterThanOrEqual(before + 10_000);
		await clearNameplateWearers(job!.payload, createTestWorkerHelpers({jobId: 1n}));
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(false);
		expect(await fonts.get(BigInt(font.id))).toBeNull();
	});

	test('font_delete_clears_wearers_media_and_row', async () => {
		const font = await createFont().expect(HTTP_STATUS.OK).execute();
		const wearer = await member();
		const guild = await createGuild(harness, wearer.token, 'Font Guild');
		await wear(wearer, guild, {name_font_id: font.id});
		expect(await fonts.listWearers(BigInt(font.id))).toHaveLength(1);
		const key = `cosmetic-fonts/${font.id}/${font.asset}.ttf`;

		await createBuilder(harness, admin.token)
			.delete(`/admin/cosmetics/fonts/${font.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect((await memberOf(wearer, guild)).cosmetics).toBeUndefined();
		expect(await fonts.listWearers(BigInt(font.id))).toEqual([]);
		expect(await fonts.get(BigInt(font.id))).toBeNull();
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(false);
		// Its family is free again.
		await createFont().expect(HTTP_STATUS.OK).execute();
	});

	test('admin_lists_and_deletes_any_guild_banner_under_asset_purge', async () => {
		const owner = await member();
		const guild = await createGuild(harness, owner.token, 'Purged Guild');
		const banner = await createBuilder<NameplateResponse>(harness, owner.token)
			.post(`/guilds/${guild.id}/nameplates`)
			.body({name: 'Community', image: bannerDataUri})
			.expect(HTTP_STATUS.OK)
			.execute();
		await wear(owner, guild, {nameplate_id: banner.id});
		const purger = await createAdminWithAcls(harness, [AdminACLs.ASSET_PURGE]);

		const listed = await createBuilder<NameplateListResponse>(harness, purger.token)
			.get(`/admin/guilds/${guild.id}/nameplates`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({id: banner.id, guild_id: guild.id, name: 'Community', worn_by: 1});
		expect(listed[0]!.user?.id).toBe(owner.userId);

		// An instance banner is not any guild's: the guild routes do not reach it.
		const instance = await createInstanceBanner().expect(HTTP_STATUS.OK).execute();
		await createBuilder(harness, purger.token)
			.delete(`/admin/guilds/0/nameplates/${instance.id}`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD)
			.execute();
		await createBuilder(harness, purger.token)
			.delete(`/admin/guilds/${guild.id}/nameplates/${instance.id}`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await createBuilder(harness, purger.token)
			.get(`/admin/guilds/${MISSING_ID}/nameplates`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD)
			.execute();

		await createBuilder(harness, purger.token)
			.delete(`/admin/guilds/${guild.id}/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// Task 10's clearing job took it off the wearer, then removed the media and rows.
		expect((await memberOf(owner, guild)).cosmetics).toBeUndefined();
		expect(await nameplates.getById(BigInt(banner.id))).toBeNull();
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, `nameplates/${banner.id}/${banner.asset}`)).toBe(
			false,
		);
		expect(
			await createBuilder<NameplateListResponse>(harness, purger.token)
				.get(`/admin/guilds/${guild.id}/nameplates`)
				.expect(HTTP_STATUS.OK)
				.execute(),
		).toEqual([]);
	});

	test('rename_racing_a_delete_leaves_no_partial_row', async () => {
		const row = nameplateRow(1);
		await nameplates.create(row);
		const racing = new NameplateRepository();
		// The rename read the row, then a delete finished before its write.
		vi.spyOn(racing, 'get').mockResolvedValueOnce(row);
		await nameplates.delete(INSTANCE_SCOPE, row.nameplate_id);
		expect(await racing.rename(INSTANCE_SCOPE, row.nameplate_id, 'Too late')).toBeNull();
		expect(await nameplates.get(INSTANCE_SCOPE, row.nameplate_id)).toBeNull();

		await nameplates.create(row);
		vi.spyOn(racing, 'get').mockResolvedValueOnce(row);
		await nameplates.delete(INSTANCE_SCOPE, row.nameplate_id);
		expect(await racing.markUnavailable(INSTANCE_SCOPE, row.nameplate_id)).toBe(false);
		expect(await nameplates.get(INSTANCE_SCOPE, row.nameplate_id)).toBeNull();
		expect(await nameplates.getById(row.nameplate_id)).toBeNull();

		const font = fontRow(1);
		await fonts.create(font);
		const racingFonts = new CosmeticFontRepository();
		vi.spyOn(racingFonts, 'get').mockResolvedValueOnce(font);
		await fonts.delete(font.font_id);
		expect(await racingFonts.update(font.font_id, {display_name: 'Too late'})).toBeNull();
		expect(await fonts.get(font.font_id)).toBeNull();
		expect(await fonts.list()).toEqual([]);
	});
});
