// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {WORN_BY_CACHE_TTL_MS} from '@app/api/cosmetics/CosmeticsService';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {
	acceptInvite,
	addMemberRole,
	createChannelInvite,
	createGuild,
	createRole,
} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getCosmeticsService} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {MAX_GUILD_NAMEPLATES} from '@fluxer/constants/src/CosmeticsConstants';
import type {
	GuildNameplatesUpdateEvent,
	NameplateListResponse,
	NameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildAuditLogListResponse} from '@fluxer/schema/src/domains/guild/GuildAuditLogSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const NAMEPLATES_UPDATE = 'GUILD_NAMEPLATES_UPDATE';

let bannerDataUri = '';

async function makeBannerDataUri(): Promise<string> {
	const png = await sharp({
		create: {width: 640, height: 128, channels: 3, background: {r: 40, g: 90, b: 200}},
	})
		.png()
		.toBuffer();
	return `data:image/png;base64,${png.toString('base64')}`;
}

interface World {
	owner: TestAccount;
	/** A member with no expression permission. */
	plain: TestAccount;
	/** A member whose role grants `CREATE_EXPRESSIONS`. */
	creator: TestAccount;
	/** A member whose role grants `MANAGE_EXPRESSIONS` only. */
	manager: TestAccount;
	guild: GuildResponse;
}

describe('Community banner routes', () => {
	let harness: ApiTestHarness;
	let world: World;

	beforeAll(async () => {
		harness = await createApiTestHarness();
		bannerDataUri = await makeBannerDataUri();
	});

	beforeEach(async () => {
		await harness.reset();
		// The clearing job finishes a deletion (media, then rows); run it inline, as the worker would.
		setInjectedWorkerService(new SyncTaskWorkerService({clearNameplateWearers}));
		world = await createWorld();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	async function grant(guild: GuildResponse, owner: TestAccount, member: TestAccount, permission: bigint) {
		const role = await createRole(harness, owner.token, guild.id, {
			name: `perm-${permission}`,
			permissions: permission.toString(),
		});
		await addMemberRole(harness, owner.token, guild.id, member.userId, role.id);
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const guild = await createGuild(harness, owner.token, 'Banner Guild');
		const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
		const plain = await account();
		const creator = await account();
		const manager = await account();
		for (const member of [plain, creator, manager]) {
			await acceptInvite(harness, member.token, invite.code);
		}
		await grant(guild, owner, creator, Permissions.CREATE_EXPRESSIONS);
		await grant(guild, owner, manager, Permissions.MANAGE_EXPRESSIONS);
		return {owner, plain, creator, manager, guild};
	}

	function createBanner(token: string, name = 'Sunset', guildId = world.guild.id) {
		return createBuilder<NameplateResponse>(harness, token)
			.post(`/guilds/${guildId}/nameplates`)
			.body({name, image: bannerDataUri});
	}

	function renameBanner(token: string, id: string, name: string) {
		return createBuilder<NameplateResponse>(harness, token)
			.patch(`/guilds/${world.guild.id}/nameplates/${id}`)
			.body({name});
	}

	function deleteBanner(token: string, id: string) {
		return createBuilder(harness, token).delete(`/guilds/${world.guild.id}/nameplates/${id}`);
	}

	function listBanners(token: string, guildId = world.guild.id) {
		return createBuilder<NameplateListResponse>(harness, token).get(`/guilds/${guildId}/nameplates`);
	}

	async function auditLog(actionType: AuditLogActionType): Promise<GuildAuditLogListResponse> {
		return createBuilder<GuildAuditLogListResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${actionType}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	test('member_lists_banners_with_creator_and_worn_by', async () => {
		const created = await createBanner(world.owner.token).expect(HTTP_STATUS.OK).execute();
		expect(created).toMatchObject({guild_id: world.guild.id, name: 'Sunset', animated: false, worn_by: 0});
		expect(created.asset).toMatch(/^[0-9a-f]{8}$/);
		expect(created.user?.id).toBe(world.owner.userId);

		const repository = new NameplateRepository();
		await repository.addWearer(BigInt(created.id), BigInt(world.guild.id), BigInt(world.plain.userId));
		await repository.addWearer(BigInt(created.id), 1420000000000000777n, BigInt(world.plain.userId));
		// Written behind the service's back: seen once the cached count (from the create) expires.
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now + WORN_BY_CACHE_TTL_MS + 1);

		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			id: created.id,
			guild_id: world.guild.id,
			name: 'Sunset',
			asset: created.asset,
			animated: false,
			worn_by: 2,
		});
		expect(list[0]!.user?.id).toBe(world.owner.userId);
	});

	test('non_member_gets_unknown_guild', async () => {
		const created = await createBanner(world.owner.token).expect(HTTP_STATUS.OK).execute();
		const outsider = await account();
		await listBanners(outsider.token).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD).execute();
		await createBanner(outsider.token).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD).execute();
		await renameBanner(outsider.token, created.id, 'Mine now')
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD)
			.execute();
		await deleteBanner(outsider.token, created.id).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD).execute();
	});

	test('create_needs_create_expressions', async () => {
		await createBanner(world.plain.token).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		await createBanner(world.manager.token).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		const created = await createBanner(world.creator.token).expect(HTTP_STATUS.OK).execute();
		expect(created.user?.id).toBe(world.creator.userId);
	});

	test('creator_renames_own', async () => {
		const created = await createBanner(world.creator.token).expect(HTTP_STATUS.OK).execute();
		const renamed = await renameBanner(world.creator.token, created.id, 'Dawn').expect(HTTP_STATUS.OK).execute();
		expect(renamed).toMatchObject({id: created.id, name: 'Dawn', asset: created.asset});
		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list.map((banner) => banner.name)).toEqual(['Dawn']);
	});

	test('manage_expressions_renames_others', async () => {
		const created = await createBanner(world.creator.token).expect(HTTP_STATUS.OK).execute();
		await renameBanner(world.manager.token, created.id, 'Moderated').expect(HTTP_STATUS.OK).execute();
		await deleteBanner(world.manager.token, created.id).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect(await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute()).toEqual([]);
	});

	test('plain_member_cannot_rename_others', async () => {
		const created = await createBanner(world.owner.token).expect(HTTP_STATUS.OK).execute();
		await renameBanner(world.plain.token, created.id, 'Hijacked')
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await renameBanner(world.creator.token, created.id, 'Hijacked')
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await deleteBanner(world.plain.token, created.id)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await deleteBanner(world.creator.token, created.id)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list.map((banner) => banner.name)).toEqual(['Sunset']);
	});

	test('unknown_or_foreign_banner_is_unknown_nameplate', async () => {
		const otherGuild = await createGuild(harness, world.owner.token, 'Other Guild');
		const foreign = await createBanner(world.owner.token, 'Foreign', otherGuild.id).expect(HTTP_STATUS.OK).execute();
		for (const id of ['1420000000000000999', foreign.id]) {
			await renameBanner(world.owner.token, id, 'Renamed')
				.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
				.execute();
			await deleteBanner(world.owner.token, id)
				.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
				.execute();
		}
	});

	test('name_must_be_2_to_32_chars', async () => {
		for (const name of ['a', 'x'.repeat(33)]) {
			await createBanner(world.owner.token, name)
				.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
				.execute();
		}
		const shortest = await createBanner(world.owner.token, 'ab').expect(HTTP_STATUS.OK).execute();
		await createBanner(world.owner.token, 'y'.repeat(32)).expect(HTTP_STATUS.OK).execute();
		for (const name of ['a', 'x'.repeat(33)]) {
			await renameBanner(world.owner.token, shortest.id, name)
				.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
				.execute();
		}
	});

	test('twenty_first_banner_is_max_guild_nameplates', async () => {
		const repository = new NameplateRepository();
		for (let index = 0; index < MAX_GUILD_NAMEPLATES - 1; index++) {
			await repository.create({
				guild_id: BigInt(world.guild.id),
				nameplate_id: 1420000000000001000n + BigInt(index),
				name: `Seeded ${index}`,
				hash: '0a1b2c3d',
				animated: false,
				size_bytes: 1000,
				creator_id: BigInt(world.owner.userId),
				created_at: new Date(),
				available: true,
				version: 1,
			});
		}
		await createBanner(world.owner.token, 'Twentieth').expect(HTTP_STATUS.OK).execute();
		await createBanner(world.owner.token, 'Twenty-first')
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.MAX_GUILD_NAMEPLATES)
			.execute();
		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list).toHaveLength(MAX_GUILD_NAMEPLATES);
	});

	test('two_concurrent_uploads_cannot_make_a_twenty_first_banner', async () => {
		const repository = new NameplateRepository();
		for (let index = 0; index < MAX_GUILD_NAMEPLATES - 1; index++) {
			await repository.create({
				guild_id: BigInt(world.guild.id),
				nameplate_id: 1420000000000003000n + BigInt(index),
				name: `Seeded ${index}`,
				hash: '0a1b2c3d',
				animated: false,
				size_bytes: 1000,
				creator_id: BigInt(world.owner.userId),
				created_at: new Date(),
				available: true,
				version: 1,
			});
		}
		const outcome = (token: string, name: string) =>
			createBanner(token, name)
				.execute()
				.then(
					() => 'created',
					(error: Error) => error.message,
				);
		const outcomes = await Promise.all([
			outcome(world.owner.token, 'Racer one'),
			outcome(world.creator.token, 'Racer two'),
		]);
		expect(outcomes.filter((entry) => entry === 'created')).toHaveLength(1);
		expect(outcomes.find((entry) => entry !== 'created')).toContain(APIErrorCodes.MAX_GUILD_NAMEPLATES);
		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list).toHaveLength(MAX_GUILD_NAMEPLATES);
		expect((await repository.listByGuild(BigInt(world.guild.id))).length).toBe(MAX_GUILD_NAMEPLATES);
	});

	test('patch_cannot_change_the_image', async () => {
		const created = await createBanner(world.owner.token).expect(HTTP_STATUS.OK).execute();
		await createBuilder(harness, world.owner.token)
			.patch(`/guilds/${world.guild.id}/nameplates/${created.id}`)
			.body({name: 'Replaced', image: bannerDataUri})
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list).toEqual([expect.objectContaining({name: 'Sunset', asset: created.asset})]);
	});

	test('create_rename_delete_write_audit_133_134_135', async () => {
		expect([
			AuditLogActionType.NAMEPLATE_CREATE,
			AuditLogActionType.NAMEPLATE_UPDATE,
			AuditLogActionType.NAMEPLATE_DELETE,
		]).toEqual([133, 134, 135]);
		const created = await createBanner(world.creator.token).expect(HTTP_STATUS.OK).execute();
		await renameBanner(world.creator.token, created.id, 'Dawn').expect(HTTP_STATUS.OK).execute();
		await deleteBanner(world.creator.token, created.id).expect(HTTP_STATUS.NO_CONTENT).execute();

		const expectEntry = async (action: AuditLogActionType, changeKey: string, oldValue: unknown, newValue: unknown) => {
			const log = await auditLog(action);
			expect(log.audit_log_entries).toHaveLength(1);
			const entry = log.audit_log_entries[0]!;
			expect(entry).toMatchObject({action_type: action, target_id: created.id, user_id: world.creator.userId});
			const change = entry.changes?.find((item) => item.key === changeKey);
			expect(change?.old_value).toEqual(oldValue);
			expect(change?.new_value).toEqual(newValue);
		};
		await expectEntry(AuditLogActionType.NAMEPLATE_CREATE, 'name', undefined, 'Sunset');
		await expectEntry(AuditLogActionType.NAMEPLATE_UPDATE, 'name', 'Sunset', 'Dawn');
		await expectEntry(AuditLogActionType.NAMEPLATE_DELETE, 'name', 'Dawn', undefined);
	});

	test('community_uploads_are_limited_per_user_across_communities', async () => {
		const limited = (guildId: string) =>
			createBuilder(harness, world.owner.token)
				.post(`/guilds/${guildId}/nameplates`)
				.header('x-fluxer-test-enable-rate-limits', 'true')
				.body({name: 'Sunset', image: 'bm90IGFuIGltYWdl'});
		const second = await createGuild(harness, world.owner.token, 'Second community');
		const third = await createGuild(harness, world.owner.token, 'Third community');
		// 10 in each of two communities, each at its own 10: the user's 20 is spent, a third community refuses.
		for (const guild of [world.guild.id, second.id]) {
			for (let index = 0; index < 10; index++) {
				await limited(guild).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
			}
		}
		const {response} = await limited(third.id).expect(429).executeWithResponse();
		expect(response.headers.get('X-RateLimit-Limit')).toBe('20');
		expect(RateLimitConfigs.NAMEPLATE_UPLOAD_PER_USER.config).toMatchObject({limit: 20, windowMs: 600_000});
	});

	test('delete_removes_rows_and_media', async () => {
		const created = await createBanner(world.owner.token).expect(HTTP_STATUS.OK).execute();
		const key = `nameplates/${created.id}/${created.asset}`;
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(true);
		await deleteBanner(world.owner.token, created.id).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(false);
		const repository = new NameplateRepository();
		expect(await repository.getById(BigInt(created.id))).toBeNull();
		expect(await repository.listByGuild(BigInt(world.guild.id))).toEqual([]);
		await deleteBanner(world.owner.token, created.id)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
	});

	test('delete_retry_finishes_a_delete_that_failed_after_mark_unavailable', async () => {
		const created = await createBanner(world.creator.token).expect(HTTP_STATUS.OK).execute();
		const key = `nameplates/${created.id}/${created.asset}`;
		const repository = new NameplateRepository();
		vi.spyOn(NameplateRepository.prototype, 'delete').mockRejectedValueOnce(new Error('db down'));
		await deleteBanner(world.creator.token, created.id).expect(HTTP_STATUS.INTERNAL_SERVER_ERROR).execute();
		expect((await repository.get(BigInt(world.guild.id), BigInt(created.id)))?.available).toBe(false);
		expect(await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute()).toEqual([]);

		await deleteBanner(world.plain.token, created.id)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await deleteBanner(world.creator.token, created.id).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect(await repository.getById(BigInt(created.id))).toBeNull();
		expect(await repository.listByGuild(BigInt(world.guild.id))).toEqual([]);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, key)).toBe(false);
		await deleteBanner(world.creator.token, created.id)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
	});

	test('admin_retry_finishes_a_half_deleted_banner', async () => {
		const created = await createBanner(world.owner.token).expect(HTTP_STATUS.OK).execute();
		const repository = new NameplateRepository();
		await repository.markUnavailable(BigInt(world.guild.id), BigInt(created.id));
		const admin = await account();
		await getCosmeticsService().deleteGuildNameplate(createGuildID(BigInt(world.guild.id)), BigInt(created.id), {
			kind: 'admin',
			userId: createUserID(BigInt(admin.userId)),
		});
		expect(await repository.getById(BigInt(created.id))).toBeNull();
	});

	test('half_deleted_banner_does_not_count_toward_the_limit', async () => {
		const repository = new NameplateRepository();
		for (let index = 0; index < MAX_GUILD_NAMEPLATES; index++) {
			await repository.create({
				guild_id: BigInt(world.guild.id),
				nameplate_id: 1420000000000002000n + BigInt(index),
				name: `Seeded ${index}`,
				hash: '0a1b2c3d',
				animated: false,
				size_bytes: 1000,
				creator_id: BigInt(world.owner.userId),
				created_at: new Date(),
				available: index !== 0,
				version: 1,
			});
		}
		await createBanner(world.owner.token, 'Replacement').expect(HTTP_STATUS.OK).execute();
		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list).toHaveLength(MAX_GUILD_NAMEPLATES);
	});

	test('admin_actor_deletes_without_guild_permission_or_guild_audit', async () => {
		const created = await createBanner(world.owner.token).expect(HTTP_STATUS.OK).execute();
		const admin = await account();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await getCosmeticsService().deleteGuildNameplate(createGuildID(BigInt(world.guild.id)), BigInt(created.id), {
			kind: 'admin',
			userId: createUserID(BigInt(admin.userId)),
		});
		expect(await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute()).toEqual([]);
		expect(dispatchGuild.mock.calls.filter(([params]) => params.event === NAMEPLATES_UPDATE)).toHaveLength(1);
		expect((await auditLog(AuditLogActionType.NAMEPLATE_DELETE)).audit_log_entries).toEqual([]);
	});

	test('nameplates_event_goes_only_to_the_owning_guild', async () => {
		const otherGuild = await createGuild(harness, world.owner.token, 'Bystander Guild');
		const gateway = getGatewayService();
		const dispatchGuild = vi.spyOn(gateway, 'dispatchGuild');
		const dispatchPresence = vi.spyOn(gateway, 'dispatchPresence');
		const nameplateEvents = () =>
			dispatchGuild.mock.calls.map(([params]) => params).filter((params) => params.event === NAMEPLATES_UPDATE);

		const created = await createBanner(world.creator.token).expect(HTTP_STATUS.OK).execute();
		expect(nameplateEvents()).toHaveLength(1);
		await renameBanner(world.creator.token, created.id, 'Dawn').expect(HTTP_STATUS.OK).execute();
		expect(nameplateEvents()).toHaveLength(2);
		await deleteBanner(world.creator.token, created.id).expect(HTTP_STATUS.NO_CONTENT).execute();

		const events = nameplateEvents();
		expect(events).toHaveLength(3);
		for (const event of events) {
			expect(event.guildId.toString()).toBe(world.guild.id);
			expect(event.guildId.toString()).not.toBe(otherGuild.id);
			expect((event.data as GuildNameplatesUpdateEvent).guild_id).toBe(world.guild.id);
		}
		const lists = events.map((event) => (event.data as GuildNameplatesUpdateEvent).nameplates);
		expect(lists[0]).toEqual([expect.objectContaining({id: created.id, name: 'Sunset', guild_id: world.guild.id})]);
		expect(lists[1]).toEqual([expect.objectContaining({id: created.id, name: 'Dawn'})]);
		expect(lists[2]).toEqual([]);
		expect(dispatchPresence.mock.calls.some(([params]) => params.event === NAMEPLATES_UPDATE)).toBe(false);
	});

	test('upload_rate_limit_is_10_per_10_min', async () => {
		const otherGuild = await createGuild(harness, world.owner.token, 'Second Guild');
		const attempt = (guildId: string) =>
			createBuilder(harness, world.owner.token)
				.post(`/guilds/${guildId}/nameplates`)
				.header(ENABLE_RATE_LIMITS, 'true')
				.body({name: 'x', image: bannerDataUri});
		for (let index = 0; index < 10; index++) {
			await attempt(world.guild.id).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		}
		const {response, json} = await attempt(world.guild.id).expect(429).executeWithResponse();
		const body = json as unknown as {retry_after: number; global: boolean};
		expect(body.global).toBe(false);
		// The bucket refills one upload per 600 s / 10 = 60 s, so the wait for the next one is about a minute.
		expect(body.retry_after).toBeGreaterThan(55);
		expect(body.retry_after).toBeLessThanOrEqual(60);
		expect(response.headers.get('X-RateLimit-Limit')).toBe('10');
		await attempt(otherGuild.id).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
	});

	test('upload_limit_is_shared_by_the_guild_across_users', async () => {
		// Two uploaders, each well inside their own 10 per 10 min: the community's 10 per 10 min is shared.
		const attempt = (token: string) =>
			createBuilder(harness, token)
				.post(`/guilds/${world.guild.id}/nameplates`)
				.body({name: 'Sunset', image: 'bm90IGFuIGltYWdl'});
		for (let index = 0; index < 5; index++) {
			await attempt(world.owner.token).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
			await attempt(world.creator.token).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		}
		const {response, json} = await attempt(world.creator.token).expect(429).executeWithResponse();
		const body = json as unknown as {retry_after: number; global: boolean};
		expect(body.global).toBe(false);
		expect(body.retry_after).toBeGreaterThan(0);
		expect(response.headers.get('Retry-After')).not.toBeNull();
		// Refused without a permission check passing, a request does not use the community's budget.
		await attempt(world.plain.token).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		const otherGuild = await createGuild(harness, world.creator.token, 'Elsewhere');
		await attempt(world.creator.token).expect(429).execute();
		await createBuilder(harness, world.creator.token)
			.post(`/guilds/${otherGuild.id}/nameplates`)
			.body({name: 'Sunset', image: 'bm90IGFuIGltYWdl'})
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
	});

	test('listing_banners_reads_each_wearer_count_at_most_once_per_cache_window', async () => {
		const first = await createBanner(world.owner.token, 'First').expect(HTTP_STATUS.OK).execute();
		await createBanner(world.owner.token, 'Second').expect(HTTP_STATUS.OK).execute();
		const countWearers = vi.spyOn(NameplateRepository.prototype, 'countWearers');
		for (let index = 0; index < 5; index++) {
			await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		}
		expect(countWearers.mock.calls.length).toBeLessThanOrEqual(2);
		// A wear in this process is seen at once.
		await createBuilder(harness, world.plain.token)
			.put(`/guilds/${world.guild.id}/members/@me/cosmetics`)
			.body({nameplate_id: first.id})
			.expect(HTTP_STATUS.OK)
			.execute();
		const list = await listBanners(world.plain.token).expect(HTTP_STATUS.OK).execute();
		expect(list.find((banner) => banner.id === first.id)?.worn_by).toBe(1);
	});
});
