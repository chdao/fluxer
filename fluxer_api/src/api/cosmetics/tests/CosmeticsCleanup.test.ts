// SPDX-License-Identifier: AGPL-3.0-or-later

import {createAdminWithAcls} from '@app/api/admin/tests/AdminTestUtils';
import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {createTestGuildStack} from '@app/api/channel/tests/CrosspostTestUtils';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {CLEAR_BATCH_SIZE, enqueueClear} from '@app/api/cosmetics/CosmeticsCleanup';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateImageService} from '@app/api/cosmetics/NameplateImageService';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild, leaveGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, getMediaService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getCosmeticsCleanup, getCosmeticsService, getUserRepository} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {NameplateResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const INSTANCE_NAMEPLATE_ID = 1420000000000000501n;
const FONT_ID = 1420000000000000701n;
const TASK = 'clearNameplateWearers';

let bannerDataUri = '';

async function makeBannerDataUri(): Promise<string> {
	const png = await sharp({create: {width: 640, height: 128, channels: 3, background: {r: 200, g: 60, b: 90}}})
		.png()
		.toBuffer();
	return `data:image/png;base64,${png.toString('base64')}`;
}

/**
 * The world every test starts from: `owner` owns every community; `wearer` and `bystander` are members of
 * `source` (whose banner travels) and `targetA`; `wearer` is also in `targetB` and `other` (a second source).
 */
interface World {
	owner: TestAccount;
	wearer: TestAccount;
	bystander: TestAccount;
	source: GuildResponse;
	targetA: GuildResponse;
	targetB: GuildResponse;
	other: GuildResponse;
}

describe('Cosmetics clearing jobs', () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
	const fonts = new CosmeticFontRepository();
	const guilds = new GuildRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
		bannerDataUri = await makeBannerDataUri();
	});

	beforeEach(async () => {
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		worker = new SyncTaskWorkerService({[TASK]: clearNameplateWearers}, {deferred: true});
		setInjectedWorkerService(worker);
		world = await createWorld();
		await nameplates.create(nameplateRow({guild_id: INSTANCE_SCOPE, nameplate_id: INSTANCE_NAMEPLATE_ID}));
		await fonts.create(fontRow());
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	function nameplateRow(overrides: Partial<NameplateRow>): NameplateRow {
		return {
			guild_id: INSTANCE_SCOPE,
			nameplate_id: INSTANCE_NAMEPLATE_ID,
			name: 'Aurora',
			hash: 'a_1f2e3d4c',
			animated: true,
			size_bytes: 123_456,
			creator_id: BigInt(world.owner.userId),
			created_at: new Date('2026-11-25T12:00:00Z'),
			available: true,
			version: 1,
			...overrides,
		};
	}

	function fontRow(overrides: Partial<CosmeticFontRow> = {}): CosmeticFontRow {
		return {
			scope: INSTANCE_SCOPE,
			font_id: FONT_ID,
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

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	async function join(guild: GuildResponse, member: TestAccount) {
		const invite = await createChannelInvite(harness, world.owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const wearer = await account();
		const bystander = await account();
		const source = await createGuild(harness, owner.token, 'Source');
		const targetA = await createGuild(harness, owner.token, 'Target A');
		const targetB = await createGuild(harness, owner.token, 'Target B');
		const other = await createGuild(harness, owner.token, 'Other Source');
		world = {owner, wearer, bystander, source, targetA, targetB, other};
		for (const guild of [source, targetA, targetB, other]) await join(guild, wearer);
		for (const guild of [source, targetA]) await join(guild, bystander);
		return world;
	}

	/** A banner uploaded by the owner through the route, so its media is in the CDN bucket. */
	async function uploadBanner(guild: GuildResponse, name = 'Sunset'): Promise<NameplateResponse> {
		return createBuilder<NameplateResponse>(harness, world.owner.token)
			.post(`/guilds/${guild.id}/nameplates`)
			.body({name, image: bannerDataUri})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	function wear(member: TestAccount, guild: GuildResponse, body: Record<string, unknown>) {
		return createBuilder<GuildMemberResponse>(harness, member.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body);
	}

	async function wearOk(member: TestAccount, guild: GuildResponse, body: Record<string, unknown>) {
		await wear(member, guild, body).expect(HTTP_STATUS.OK).execute();
	}

	async function stored(member: TestAccount, guild: GuildResponse) {
		return guilds.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	async function wornNameplate(member: TestAccount, guild: GuildResponse): Promise<string | null> {
		return (await stored(member, guild))?.nameplateId?.toString() ?? null;
	}

	async function wornFont(member: TestAccount, guild: GuildResponse): Promise<string | null> {
		return (await stored(member, guild))?.nameFontId?.toString() ?? null;
	}

	async function nameplateWearers(nameplateId: bigint | string): Promise<Array<string>> {
		const rows = [];
		let after: {guild_id: bigint; user_id: bigint} | undefined;
		for (;;) {
			const page = await nameplates.listWearers(BigInt(nameplateId), after);
			rows.push(...page);
			if (page.length < CLEAR_BATCH_SIZE) break;
			after = page[page.length - 1];
		}
		return rows.map((row) => `${row.guild_id}:${row.user_id}`).sort();
	}

	async function fontWearers(fontId: bigint): Promise<Array<string>> {
		return (await fonts.listWearers(fontId)).map((row) => `${row.guild_id}:${row.user_id}`).sort();
	}

	function key(guild: GuildResponse, member: TestAccount): string {
		return `${guild.id}:${member.userId}`;
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE')
			.map((params) => ({guildId: params.guildId.toString(), data: params.data as GuildMemberResponse}));
	}

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
		return result;
	}

	const removals: Array<[string, (member: TestAccount) => Promise<void>]> = [
		['leaving', async (member) => leaveGuild(harness, member.token, world.source.id)],
		[
			'kick',
			async (member) => {
				await createBuilder(harness, world.owner.token)
					.delete(`/guilds/${world.source.id}/members/${member.userId}`)
					.expect(HTTP_STATUS.NO_CONTENT)
					.execute();
			},
		],
		[
			'ban',
			async (member) => {
				await createBuilder(harness, world.owner.token)
					.put(`/guilds/${world.source.id}/bans/${member.userId}`)
					.body({})
					.expect(HTTP_STATUS.NO_CONTENT)
					.execute();
			},
		],
	];

	test.each(removals)('%s_source_clears_every_membership_with_that_source', async (_label, remove) => {
		const banner = await uploadBanner(world.source);
		const otherBanner = await uploadBanner(world.other, 'Elsewhere');
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id, name_font_id: FONT_ID.toString()});
		await wearOk(world.wearer, world.targetB, {nameplate_id: banner.id});
		await wearOk(world.wearer, world.other, {nameplate_id: otherBanner.id});
		await wearOk(world.bystander, world.targetA, {nameplate_id: banner.id});
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		await remove(world.wearer);
		expect(worker.byTask(TASK).map((job) => job.payload)).toEqual([
			{kind: 'source_left', userId: world.wearer.userId, sourceGuildId: world.source.id},
		]);
		await drain();

		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await wornNameplate(world.wearer, world.targetB)).toBeNull();
		// The font and the banner from another source stay; so does another member's banner.
		expect(await wornFont(world.wearer, world.targetA)).toBe(FONT_ID.toString());
		expect(await wornNameplate(world.wearer, world.other)).toBe(otherBanner.id);
		expect(await wornNameplate(world.bystander, world.targetA)).toBe(banner.id);
		expect(await nameplateWearers(banner.id)).toEqual([key(world.targetA, world.bystander)]);
		expect(await nameplateWearers(otherBanner.id)).toEqual([key(world.other, world.wearer)]);

		const updates = memberUpdates(dispatchGuild).filter((update) => update.data.user.id === world.wearer.userId);
		expect(updates.map((update) => update.guildId).sort()).toEqual([world.targetA.id, world.targetB.id].sort());
		const inA = updates.find((update) => update.guildId === world.targetA.id)!;
		expect(inA.data.cosmetics?.nameplate).toBeNull();
		expect(inA.data.cosmetics?.name_font?.id).toBe(FONT_ID.toString());
	});

	test('source_left_job_skips_a_member_who_rejoined_before_it_ran', async () => {
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id});
		await leaveGuild(harness, world.wearer.token, world.source.id);
		await join(world.source, world.wearer);
		await drain();
		expect(await wornNameplate(world.wearer, world.targetA)).toBe(banner.id);
	});

	test('leaving_a_community_without_banners_enqueues_nothing', async () => {
		await wearOk(world.wearer, world.targetA, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		await leaveGuild(harness, world.wearer.token, world.targetB.id);
		expect(worker.byTask(TASK)).toEqual([]);
	});

	test('deleting_a_banner_clears_every_wearer_then_the_media', async () => {
		const banner = await uploadBanner(world.source);
		const mediaKey = `nameplates/${banner.id}/${banner.asset}`;
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id});
		await wearOk(world.wearer, world.source, {nameplate_id: banner.id});
		await wearOk(world.bystander, world.targetA, {nameplate_id: banner.id});
		const order: Array<string> = [];
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild').mockImplementation(async (params) => {
			if (params.event === 'GUILD_MEMBER_UPDATE') order.push('member_update');
		});
		const realDeleteMedia = NameplateImageService.prototype.deleteMedia;
		vi.spyOn(NameplateImageService.prototype, 'deleteMedia').mockImplementation(async function (
			this: NameplateImageService,
			nameplateId: bigint,
			hash: string,
		) {
			order.push('media');
			await realDeleteMedia.call(this, nameplateId, hash);
		});

		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.source.id}/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// Until the job runs the banner is hidden and refused, and its media is still there for its wearers.
		expect((await nameplates.getById(BigInt(banner.id)))?.available).toBe(false);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, mediaKey)).toBe(true);
		expect(worker.byTask(TASK).map((job) => job.payload)).toEqual([
			{kind: 'nameplate_deleted', nameplateId: banner.id},
		]);

		await drain();
		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await wornNameplate(world.wearer, world.source)).toBeNull();
		expect(await wornNameplate(world.bystander, world.targetA)).toBeNull();
		expect(await nameplateWearers(banner.id)).toEqual([]);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, mediaKey)).toBe(false);
		expect(await nameplates.getById(BigInt(banner.id))).toBeNull();
		expect(await nameplates.listByGuild(BigInt(world.source.id))).toEqual([]);
		expect(order).toEqual(['member_update', 'member_update', 'member_update', 'media']);
		expect(memberUpdates(dispatchGuild)).toHaveLength(3);
	});

	test('deleting_an_instance_banner_clears_every_wearer', async () => {
		await wearOk(world.wearer, world.targetA, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		await wearOk(world.wearer, world.targetB, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		await getCosmeticsService().deleteGuildNameplate(createGuildID(INSTANCE_SCOPE), INSTANCE_NAMEPLATE_ID, {
			kind: 'admin',
			userId: createUserID(BigInt(world.owner.userId)),
		});
		await drain();
		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await wornNameplate(world.wearer, world.targetB)).toBeNull();
		expect(await nameplates.getById(INSTANCE_NAMEPLATE_ID)).toBeNull();
	});

	test('deleting_a_guild_deletes_its_banners_and_clears_wearers', async () => {
		const first = await uploadBanner(world.source, 'First');
		const second = await uploadBanner(world.source, 'Second');
		await wearOk(world.wearer, world.targetA, {nameplate_id: first.id});
		await wearOk(world.bystander, world.targetA, {nameplate_id: second.id});
		await wearOk(world.wearer, world.targetB, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});

		await createTestGuildStack().guildService.data.operations.purgeGuild(
			createGuildID(BigInt(world.source.id)),
			'purge',
		);
		await drain();

		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await wornNameplate(world.bystander, world.targetA)).toBeNull();
		expect(await wornNameplate(world.wearer, world.targetB)).toBe(INSTANCE_NAMEPLATE_ID.toString());
		for (const banner of [first, second]) {
			expect(await nameplates.getById(BigInt(banner.id))).toBeNull();
			expect(await nameplateWearers(banner.id)).toEqual([]);
			expect(harness.storageService.hasObject(Config.s3.buckets.cdn, `nameplates/${banner.id}/${banner.asset}`)).toBe(
				false,
			);
		}
		expect(await nameplates.listByGuild(BigInt(world.source.id))).toEqual([]);
	});

	test('every_community_and_instance_deletion_removes_an_animated_banners_still_with_it', async () => {
		// Two frames that differ, so the GIF really animates.
		const frames = Buffer.concat([Buffer.alloc(640 * 128 * 3, 40), Buffer.alloc(640 * 128 * 3, 200)]);
		const gif = await sharp(frames, {
			raw: {width: 640, height: 256, channels: 3, pageHeight: 128},
		})
			.gif({delay: [100, 100], loop: 0})
			.toBuffer();
		const animatedUri = `data:image/gif;base64,${gif.toString('base64')}`;
		const upload = (guild: GuildResponse, name: string) =>
			createBuilder<NameplateResponse>(harness, world.owner.token)
				.post(`/guilds/${guild.id}/nameplates`)
				.body({name, image: animatedUri})
				.expect(HTTP_STATUS.OK)
				.execute();
		const stored = (key: string) => harness.storageService.hasObject(Config.s3.buckets.cdn, key);
		const keys = (banner: {id: string; asset: string}) => {
			const digest = banner.asset.replace(/^a_/, '');
			return {animation: `nameplates/${banner.id}/${digest}`, still: `nameplate-stills/${banner.id}/${digest}`};
		};
		const both = (banner: {id: string; asset: string}) => {
			const {animation, still} = keys(banner);
			return [stored(animation), stored(still)];
		};

		// A community's own delete.
		const own = await upload(world.source, 'Own');
		expect(own.asset).toMatch(/^a_/);
		expect(both(own)).toEqual([true, true]);
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.source.id}/nameplates/${own.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// Hidden at once, its media kept for the clearing job, which removes both.
		expect(both(own)).toEqual([true, true]);
		await drain();
		expect(both(own)).toEqual([false, false]);

		// An admin's removal of a community's banner, and an instance banner deleted by an admin.
		const admin = await createAdminWithAcls(harness, [AdminACLs.ASSET_PURGE]);
		const removed = await upload(world.source, 'Removed');
		await createBuilder(harness, admin.token)
			.delete(`/admin/guilds/${world.source.id}/nameplates/${removed.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await drain();
		expect(both(removed)).toEqual([false, false]);

		const prepared = await new NameplateImageService(harness.storageService, getMediaService()).prepare(
			animatedUri,
			8 * 1024 * 1024,
		);
		const instanceId = 1420000000000000599n;
		await new NameplateImageService(harness.storageService, getMediaService()).upload(instanceId, prepared);
		await nameplates.create(nameplateRow({nameplate_id: instanceId, hash: prepared.hash, animated: true}));
		const instance = {id: instanceId.toString(), asset: prepared.hash};
		expect(both(instance)).toEqual([true, true]);
		await getCosmeticsService().deleteGuildNameplate(createGuildID(INSTANCE_SCOPE), instanceId, {
			kind: 'admin',
			userId: createUserID(BigInt(world.owner.userId)),
		});
		await drain();
		expect(both(instance)).toEqual([false, false]);

		// A community deleted with its banners.
		const purged = await upload(world.other, 'Purged');
		await createTestGuildStack().guildService.data.operations.purgeGuild(
			createGuildID(BigInt(world.other.id)),
			'purge',
		);
		await drain();
		expect(both(purged)).toEqual([false, false]);
	});

	test('deleting_a_guild_queues_its_banner_jobs_only_after_its_member_rows_are_gone', async () => {
		// A job that started while the community's member rows still existed could read (source, wearer) under
		// the member lock and write it back after the unlocked member delete: a ghost membership.
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.source, {nameplate_id: banner.id});
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id});
		const sourceId = createGuildID(BigInt(world.source.id));
		const seen: Array<{members: number; available: boolean | undefined}> = [];
		const addJob = worker.addJob.bind(worker);
		vi.spyOn(worker, 'addJob').mockImplementation(async (taskType, payload, options) => {
			if (taskType === TASK) {
				seen.push({
					members: (await guilds.listMembers(sourceId)).length,
					available: (await nameplates.getById(BigInt(banner.id)))?.available,
				});
			}
			return addJob(taskType, payload, options);
		});

		await createTestGuildStack().guildService.data.operations.purgeGuild(sourceId, 'purge');

		expect(seen).toEqual([{members: 0, available: false}]);
		await drain();
		expect(await stored(world.wearer, world.source)).toBeNull();
		expect(await getUserRepository().getUserGuildIds(createUserID(BigInt(world.wearer.userId)))).not.toContain(
			sourceId,
		);
		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await nameplates.getById(BigInt(banner.id))).toBeNull();
	});

	test('a_guild_deletion_that_failed_to_queue_its_banner_jobs_queues_them_on_retry', async () => {
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id});
		const sourceId = createGuildID(BigInt(world.source.id));
		const operations = createTestGuildStack().guildService.data.operations;
		worker.failure = (taskType) => (taskType === TASK ? new Error('queue down') : null);

		await expect(operations.purgeGuild(sourceId, 'purge')).rejects.toThrow('queue down');
		// The banner is already hidden, so nobody can pick it up while the deletion waits for its retry.
		expect((await nameplates.getById(BigInt(banner.id)))?.available).toBe(false);

		worker.failure = null;
		await operations.purgeGuild(sourceId, 'purge');
		await drain();
		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await nameplates.getById(BigInt(banner.id))).toBeNull();
		expect(await nameplates.listByGuild(BigInt(world.source.id))).toEqual([]);
	});

	test('deleting_a_guild_leaves_no_wearer_rows_for_its_members', async () => {
		await wearOk(world.wearer, world.targetA, {
			nameplate_id: INSTANCE_NAMEPLATE_ID.toString(),
			name_font_id: FONT_ID.toString(),
		});
		await wearOk(world.wearer, world.targetB, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		await createTestGuildStack().guildService.data.operations.purgeGuild(
			createGuildID(BigInt(world.targetA.id)),
			'purge',
		);
		expect(await nameplateWearers(INSTANCE_NAMEPLATE_ID)).toEqual([key(world.targetB, world.wearer)]);
		expect(await fontWearers(FONT_ID)).toEqual([]);
	});

	test('blocking_clears_wearers_in_that_guild_only', async () => {
		await wearOk(world.wearer, world.targetA, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		await wearOk(world.bystander, world.targetA, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		await wearOk(world.wearer, world.targetB, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const targetA = createGuildID(BigInt(world.targetA.id));
		const current = await guilds.findUnique(targetA);
		await guilds.upsertPartial(targetA, {nameplate_blocklist: new Set([INSTANCE_NAMEPLATE_ID])}, current!.toRow());

		await enqueueClear({kind: 'blocked', guildId: BigInt(world.targetA.id), nameplateId: INSTANCE_NAMEPLATE_ID});
		await drain();

		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await wornNameplate(world.bystander, world.targetA)).toBeNull();
		expect(await wornNameplate(world.wearer, world.targetB)).toBe(INSTANCE_NAMEPLATE_ID.toString());
		expect(await nameplateWearers(INSTANCE_NAMEPLATE_ID)).toEqual([key(world.targetB, world.wearer)]);
		const updates = memberUpdates(dispatchGuild);
		expect(updates.map((update) => update.guildId)).toEqual([world.targetA.id, world.targetA.id]);
	});

	test('blocked_job_does_nothing_once_the_block_is_lifted', async () => {
		await wearOk(world.wearer, world.targetA, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		await enqueueClear({kind: 'blocked', guildId: BigInt(world.targetA.id), nameplateId: INSTANCE_NAMEPLATE_ID});
		await drain();
		expect(await wornNameplate(world.wearer, world.targetA)).toBe(INSTANCE_NAMEPLATE_ID.toString());
	});

	test('deleting_a_font_clears_every_wearer', async () => {
		await wearOk(world.wearer, world.targetA, {
			nameplate_id: INSTANCE_NAMEPLATE_ID.toString(),
			name_font_id: FONT_ID.toString(),
		});
		await wearOk(world.wearer, world.targetB, {name_font_id: FONT_ID.toString()});
		await wearOk(world.bystander, world.targetA, {name_font_id: FONT_ID.toString()});
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await fonts.update(FONT_ID, {available: false});

		await enqueueClear({kind: 'font_deleted', fontId: FONT_ID});
		await drain();

		expect(await wornFont(world.wearer, world.targetA)).toBeNull();
		expect(await wornFont(world.wearer, world.targetB)).toBeNull();
		expect(await wornFont(world.bystander, world.targetA)).toBeNull();
		expect(await wornNameplate(world.wearer, world.targetA)).toBe(INSTANCE_NAMEPLATE_ID.toString());
		expect(await fontWearers(FONT_ID)).toEqual([]);
		expect(memberUpdates(dispatchGuild)).toHaveLength(3);
	});

	test('leaving_the_wearing_guild_leaves_nothing_behind', async () => {
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id, name_font_id: FONT_ID.toString()});
		await wearOk(world.wearer, world.targetB, {nameplate_id: banner.id, name_font_id: FONT_ID.toString()});

		await leaveGuild(harness, world.wearer.token, world.targetA.id);
		// Synchronously, without waiting for a job.
		expect(await nameplateWearers(banner.id)).toEqual([key(world.targetB, world.wearer)]);
		expect(await fontWearers(FONT_ID)).toEqual([key(world.targetB, world.wearer)]);
		expect(await stored(world.wearer, world.targetA)).toBeNull();
		expect(worker.byTask(TASK)).toEqual([]);
	});

	test('rejoin_starts_without_cosmetics', async () => {
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id, name_font_id: FONT_ID.toString()});
		await wearOk(world.wearer, world.targetB, {nameplate_id: banner.id});

		// Leaving the wearing community and coming back starts bare.
		await leaveGuild(harness, world.wearer.token, world.targetA.id);
		await join(world.targetA, world.wearer);
		const rejoined = await stored(world.wearer, world.targetA);
		expect(rejoined?.nameplateId).toBeNull();
		expect(rejoined?.nameplateHash).toBeNull();
		expect(rejoined?.nameplateSourceGuildId).toBeNull();
		expect(rejoined?.nameFontId).toBeNull();
		expect(rejoined?.nameFontHash).toBeNull();
		const member = await createBuilder<GuildMemberResponse>(harness, world.owner.token)
			.get(`/guilds/${world.targetA.id}/members/${world.wearer.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect('cosmetics' in member).toBe(false);

		// A choice cleared by leaving the source stays cleared after rejoining the source.
		await leaveGuild(harness, world.wearer.token, world.source.id);
		await drain();
		expect(await wornNameplate(world.wearer, world.targetB)).toBeNull();
		await join(world.source, world.wearer);
		await drain();
		expect(await wornNameplate(world.wearer, world.targetB)).toBeNull();
		expect(await nameplateWearers(banner.id)).toEqual([]);
	});

	test('wear_after_delete_is_unknown_nameplate', async () => {
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id});
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.source.id}/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// The deletion marked it unavailable first, so a wear racing the job is refused.
		await wear(world.bystander, world.targetA, {nameplate_id: banner.id})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await wear(world.wearer, world.targetB, {nameplate_id: banner.id})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await drain();
		expect(await nameplateWearers(banner.id)).toEqual([]);
		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await wornNameplate(world.bystander, world.targetA)).toBeNull();
	});

	test('wear_racing_a_banner_deletion_and_its_job_is_refused', async () => {
		const banner = await uploadBanner(world.source);
		// The wear passed its check; the banner is deleted and its clearing job walks the wearer index (and deletes
		// the media) before this wear is indexed. The check after indexing sees the deletion and refuses the wear.
		const addWearer = NameplateRepository.prototype.addWearer;
		let raced = false;
		vi.spyOn(NameplateRepository.prototype, 'addWearer').mockImplementation(async function (
			this: NameplateRepository,
			...args: Parameters<NameplateRepository['addWearer']>
		) {
			if (!raced) {
				raced = true;
				await createBuilder(harness, world.owner.token)
					.delete(`/guilds/${world.source.id}/nameplates/${banner.id}`)
					.expect(HTTP_STATUS.NO_CONTENT)
					.execute();
				await drain();
			}
			return addWearer.apply(this, args);
		});
		await wear(world.wearer, world.targetA, {nameplate_id: banner.id})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		expect(raced).toBe(true);
		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
		expect(await nameplateWearers(banner.id)).toEqual([]);
		expect(await nameplates.getById(BigInt(banner.id))).toBeNull();
	});

	test('a_deletion_whose_job_gave_up_stays_findable_and_can_be_retried', async () => {
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.targetA, {nameplate_id: banner.id});
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.source.id}/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// Every delivery of the clearing job failed: the banner is hidden but not gone.
		worker.clear();
		const admin = await createAdminWithAcls(harness, [AdminACLs.ASSET_PURGE]);
		const listed = await createBuilder<Array<NameplateResponse & {available?: boolean}>>(harness, admin.token)
			.get(`/admin/guilds/${world.source.id}/nameplates`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(listed).toEqual([expect.objectContaining({id: banner.id, available: false})]);
		// Still hidden from the community and refused to wearers.
		const forMembers = await createBuilder<Array<NameplateResponse>>(harness, world.owner.token)
			.get(`/guilds/${world.source.id}/nameplates`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(forMembers).toEqual([]);
		// The admin retries the delete: the job runs again and finishes.
		await createBuilder(harness, admin.token)
			.delete(`/admin/guilds/${world.source.id}/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await drain();
		expect(await nameplates.getById(BigInt(banner.id))).toBeNull();
		expect(await wornNameplate(world.wearer, world.targetA)).toBeNull();
	});

	test('a_stale_wearer_row_is_removed_without_touching_the_member', async () => {
		const banner = await uploadBanner(world.source);
		await wearOk(world.wearer, world.targetA, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()});
		// Index rows left by failed writes: one for a member who wears something else, one for a non-member.
		await nameplates.addWearer(BigInt(banner.id), BigInt(world.targetA.id), BigInt(world.wearer.userId));
		await nameplates.addWearer(BigInt(banner.id), BigInt(world.targetB.id), BigInt(world.bystander.userId));
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.source.id}/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await drain();

		expect(await wornNameplate(world.wearer, world.targetA)).toBe(INSTANCE_NAMEPLATE_ID.toString());
		expect(await nameplateWearers(banner.id)).toEqual([]);
		expect(await nameplateWearers(INSTANCE_NAMEPLATE_ID)).toEqual([key(world.targetA, world.wearer)]);
		expect(memberUpdates(dispatchGuild)).toEqual([]);
	});

	test('clearing_batches_by_100', async () => {
		const guildId = BigInt(world.targetA.id);
		const total = 250;
		const firstUser = 1430000000000000000n;
		for (let index = 0; index < total; index++) {
			const userId = firstUser + BigInt(index);
			await guilds.upsertMember({
				guild_id: createGuildID(guildId),
				user_id: createUserID(userId),
				joined_at: new Date('2026-11-25T12:00:00Z'),
				nick: null,
				avatar_hash: null,
				banner_hash: null,
				bio: null,
				pronouns: null,
				accent_color: null,
				join_source_type: null,
				source_invite_code: null,
				inviter_id: null,
				deaf: false,
				mute: false,
				communication_disabled_until: null,
				role_ids: null,
				is_premium_sanitized: null,
				temporary: false,
				profile_flags: null,
				version: 1,
				nameplate_id: INSTANCE_NAMEPLATE_ID,
				nameplate_hash: 'a_1f2e3d4c',
				nameplate_source_guild_id: INSTANCE_SCOPE,
				name_font_id: null,
				name_font_hash: null,
			});
			await nameplates.addWearer(INSTANCE_NAMEPLATE_ID, guildId, userId);
		}
		const listWearers = vi.spyOn(NameplateRepository.prototype, 'listWearers');
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		const result = await getCosmeticsCleanup().run({kind: 'nameplate_deleted', nameplateId: INSTANCE_NAMEPLATE_ID});

		expect(result.batches).toBe(3);
		expect(result.cleared).toBe(total);
		expect(listWearers.mock.calls.map((call) => call[2] ?? CLEAR_BATCH_SIZE)).toEqual([100, 100, 100]);
		expect(memberUpdates(dispatchGuild)).toHaveLength(total);
		expect(await nameplateWearers(INSTANCE_NAMEPLATE_ID)).toEqual([]);
		const sample = await guilds.getMember(createGuildID(guildId), createUserID(firstUser + 249n));
		expect(sample?.nameplateId).toBeNull();
	});
});
