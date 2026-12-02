// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {APPLY_COSMETICS_EVERYWHERE_TASK} from '@app/api/cosmetics/CosmeticsEverywhere';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild, getMember} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {INSTANCE_SCOPE, NAMEPLATE_FLAGS} from '@fluxer/constants/src/CosmeticsConstants';
import type {CosmeticsEverywhereResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const CLEAR_TASK = 'clearNameplateWearers';
const INSTANCE_BANNER = 1420000000000000501n;
const SOURCE_BANNER = 1420000000000000601n;
const OTHER_INSTANCE_BANNER = 1420000000000000502n;
const FONT_ID = 1420000000000000701n;

/** `owner` owns every community; `wearer` is a member of `source` (which owns `SOURCE_BANNER`) and of `home`. */
interface World {
	owner: TestAccount;
	wearer: TestAccount;
	source: GuildResponse;
	home: GuildResponse;
}

describe("Community banner switches: hide other communities' banners, keep ours inside (#1541)", () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
	const fonts = new CosmeticFontRepository();
	const guilds = new GuildRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		clearPersonalNameplateCacheForTesting();
		worker = new SyncTaskWorkerService(
			{[APPLY_COSMETICS_EVERYWHERE_TASK]: applyCosmeticsEverywhere, [CLEAR_TASK]: clearNameplateWearers},
			{deferred: true},
		);
		setInjectedWorkerService(worker);
		world = await createWorld();
		await nameplates.create(banner(INSTANCE_SCOPE, INSTANCE_BANNER));
		await nameplates.create(banner(INSTANCE_SCOPE, OTHER_INSTANCE_BANNER));
		await nameplates.create(banner(BigInt(world.source.id), SOURCE_BANNER));
		await fonts.create(fontRow());
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	function banner(guildId: bigint, id: bigint): NameplateRow {
		return {
			guild_id: guildId,
			nameplate_id: id,
			name: `Banner ${id}`,
			hash: '1f2e3d4c',
			animated: false,
			size_bytes: 12_345,
			creator_id: BigInt(world.owner.userId),
			created_at: new Date('2026-11-25T12:00:00Z'),
			available: true,
			version: 1,
		};
	}

	function fontRow(): CosmeticFontRow {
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
		};
	}

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	async function join(guild: GuildResponse, member = world.wearer) {
		const invite = await createChannelInvite(harness, world.owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const wearer = await account();
		const source = await createGuild(harness, owner.token, 'Source');
		const home = await createGuild(harness, owner.token, 'Home');
		world = {owner, wearer, source, home};
		await join(source, wearer);
		await join(home, wearer);
		return world;
	}

	async function everywhere(body: Record<string, unknown>, member = world.wearer) {
		const answer = await createBuilder<CosmeticsEverywhereResponse>(harness, member.token)
			.put('/users/@me/cosmetics/everywhere')
			.body(body)
			.expect(202)
			.execute();
		await drain();
		return answer;
	}

	function putMine(guild: GuildResponse, body: Record<string, unknown>) {
		return createBuilder<GuildMemberResponse>(harness, world.wearer.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function stored(guild: GuildResponse, member = world.wearer) {
		return guilds.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	async function payload(
		guild: GuildResponse,
		member = world.wearer,
		viewer = world.owner,
	): Promise<GuildMemberResponse> {
		return getMember(harness, viewer.token, guild.id, member.userId);
	}

	async function drain() {
		const result = await worker.drain({});
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>, guild: GuildResponse) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE' && params.guildId.toString() === guild.id);
	}

	function patchFlags(guild: GuildResponse, flags: number, mask?: number, token = world.owner.token) {
		const body: Record<string, unknown> = {nameplate_flags: flags};
		if (mask !== undefined) body.nameplate_flags_mask = mask;
		return createBuilder<GuildResponse>(harness, token).patch(`/guilds/${guild.id}`).body(body);
	}

	async function storedFlags(guild: GuildResponse): Promise<number | undefined> {
		return (await guilds.findUnique(createGuildID(BigInt(guild.id))))?.nameplateFlags;
	}

	const HIDE_EXTERNAL = NAMEPLATE_FLAGS.HIDE_EXTERNAL_NAMEPLATES;
	const KEEP_INSIDE = NAMEPLATE_FLAGS.NO_WEAR_ELSEWHERE;

	test('hiding_other_communities_banners_hides_only_foreign_community_banners', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		const other = await account();
		await join(world.home, other);
		await join(world.source, other);
		await createBuilder(harness, other.token)
			.put(`/guilds/${world.home.id}/members/@me/cosmetics`)
			.body({nameplate_id: INSTANCE_BANNER.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		const answer = await patchFlags(world.home, HIDE_EXTERNAL, HIDE_EXTERNAL).expect(HTTP_STATUS.OK).execute();
		expect(answer.nameplate_flags).toBe(HIDE_EXTERNAL);
		await drain();

		// Stored as chosen; not shown here. Instance banners still show here, and the source still shows its own.
		expect((await stored(world.home))?.nameplateId).toBe(SOURCE_BANNER);
		expect((await payload(world.home)).cosmetics?.nameplate ?? null).toBeNull();
		expect((await payload(world.home, other)).cosmetics?.nameplate?.id).toBe(INSTANCE_BANNER.toString());
		expect((await payload(world.source)).cosmetics?.nameplate?.id).toBe(SOURCE_BANNER.toString());
		// The walk re-sent the foreign wearer's update in that community only, and nobody else's.
		const updates = memberUpdates(dispatchGuild, world.home);
		expect(updates).toHaveLength(1);

		await patchFlags(world.home, 0, HIDE_EXTERNAL).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect((await payload(world.home)).cosmetics?.nameplate?.id).toBe(SOURCE_BANNER.toString());
	});

	test('keeping_banners_inside_takes_them_off_elsewhere_and_refuses_new_wears', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		const elsewhere = await createGuild(harness, world.owner.token, 'Elsewhere');
		await join(elsewhere);
		expect((await stored(elsewhere))?.nameplateId).toBe(SOURCE_BANNER);

		await patchFlags(world.source, KEEP_INSIDE, KEEP_INSIDE).expect(HTTP_STATUS.OK).execute();
		// Hidden elsewhere at once, before the walk.
		expect((await payload(world.home)).cosmetics?.nameplate ?? null).toBeNull();
		await drain();
		// Taken off every membership outside the source; kept in the source.
		expect((await stored(world.home))?.nameplateId).toBeNull();
		expect((await stored(elsewhere))?.nameplateId).toBeNull();
		expect((await stored(world.source))?.nameplateId).toBe(SOURCE_BANNER);
		const wearers = await nameplates.listWearers(SOURCE_BANNER, undefined, 50);
		expect(wearers.map((row) => row.guild_id.toString())).toEqual([world.source.id]);

		// New wears outside the source are refused, everywhere skips every other community, and the default no
		// longer follows into a new community.
		await createBuilder(harness, world.wearer.token)
			.put(`/guilds/${world.home.id}/members/@me/cosmetics`)
			.body({nameplate_id: SOURCE_BANNER.toString()})
			.expect(HTTP_STATUS.FORBIDDEN)
			.execute();
		const answer = await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		expect(answer).toMatchObject({guild_count: 1, skipped_count: 2});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.nameplateId).toBeNull();

		// Let out again: members may choose it again (nothing comes back by itself).
		await patchFlags(world.source, 0, KEEP_INSIDE).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect((await stored(world.home))?.nameplateId).toBeNull();
		await putMine(world.home, {nameplate_id: SOURCE_BANNER.toString()});
		expect((await stored(world.home))?.nameplateId).toBe(SOURCE_BANNER);
	});

	test('a_request_without_mask_never_changes_the_new_bits', async () => {
		await patchFlags(world.home, HIDE_EXTERNAL | KEEP_INSIDE, HIDE_EXTERNAL | KEEP_INSIDE)
			.expect(HTTP_STATUS.OK)
			.execute();
		await patchFlags(world.home, 1).expect(HTTP_STATUS.OK).execute();
		expect(await storedFlags(world.home)).toBe(1 | HIDE_EXTERNAL | KEEP_INSIDE);
		// A bit outside the mask, and a mask outside the supported bits, are refused.
		await patchFlags(world.home, KEEP_INSIDE, HIDE_EXTERNAL).expect(HTTP_STATUS.BAD_REQUEST).execute();
		await patchFlags(world.home, 32, 32).expect(HTTP_STATUS.BAD_REQUEST).execute();
	});

	test('the_switches_need_manage_guild', async () => {
		await patchFlags(world.home, KEEP_INSIDE, KEEP_INSIDE, world.wearer.token).expect(HTTP_STATUS.FORBIDDEN).execute();
		expect(await storedFlags(world.home)).toBe(0);
	});

	test('discovery_advertises_the_switches', async () => {
		const answer = await createBuilderWithoutAuth<{features: Record<string, unknown>}>(harness)
			.get('/.well-known/fluxer')
			.execute();
		expect(answer.features.nameplate_switches_external).toBe(true);
		const shared = JSON.parse(
			readFileSync(
				resolve(__dirname, '../../../../../packages/constants/fixtures/nameplate_switches/discovery_features.json'),
				'utf8',
			),
		) as Record<string, unknown>;
		for (const [key, value] of Object.entries(shared)) expect(answer.features[key]).toBe(value);
	});
	test('the_shared_fixtures_are_accepted', async () => {
		const fixture = (name: string) =>
			JSON.parse(
				readFileSync(resolve(__dirname, '../../../../../packages/constants/fixtures/nameplate_switches', name), 'utf8'),
			) as {nameplate_flags: number; nameplate_flags_mask: number};
		const hide = fixture('patch_hide_external_request.json');
		const keep = fixture('patch_keep_inside_request.json');
		const off = fixture('patch_both_off_request.json');
		await patchFlags(world.home, hide.nameplate_flags, hide.nameplate_flags_mask).expect(HTTP_STATUS.OK).execute();
		await patchFlags(world.home, keep.nameplate_flags, keep.nameplate_flags_mask).expect(HTTP_STATUS.OK).execute();
		expect(await storedFlags(world.home)).toBe(HIDE_EXTERNAL | KEEP_INSIDE);
		await patchFlags(world.home, off.nameplate_flags, off.nameplate_flags_mask).expect(HTTP_STATUS.OK).execute();
		expect(await storedFlags(world.home)).toBe(0);
	});
	test('everywhere_counts_communities_that_hide_the_foreign_banner_as_hidden', async () => {
		// home hides banners from other communities; the source never hides its own; instance banners are never foreign.
		await patchFlags(world.home, HIDE_EXTERNAL, HIDE_EXTERNAL).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect(await everywhere({nameplate_id: SOURCE_BANNER.toString()})).toEqual({
			guild_count: 2,
			skipped_count: 0,
			hidden_count: 1,
		});
		expect(await everywhere({nameplate_id: INSTANCE_BANNER.toString()})).toEqual({
			guild_count: 2,
			skipped_count: 0,
			hidden_count: 0,
		});
	});
	test('the_keep_inside_walk_does_nothing_when_the_switch_was_cleared_before_it_ran', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		await patchFlags(world.source, KEEP_INSIDE, KEEP_INSIDE).expect(HTTP_STATUS.OK).execute();
		await patchFlags(world.source, 0, KEEP_INSIDE).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect((await stored(world.home))?.nameplateId).toBe(SOURCE_BANNER);
		expect((await payload(world.home)).cosmetics?.nameplate?.id).toBe(SOURCE_BANNER.toString());
	});
});
