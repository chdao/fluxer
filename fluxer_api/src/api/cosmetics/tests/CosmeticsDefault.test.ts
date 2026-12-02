// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {CosmeticsDefaultRepository} from '@app/api/cosmetics/CosmeticsDefaultRepository';
import {APPLY_COSMETICS_EVERYWHERE_TASK} from '@app/api/cosmetics/CosmeticsEverywhere';
import {CosmeticsService} from '@app/api/cosmetics/CosmeticsService';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {
	acceptInvite,
	createChannelInvite,
	createGuild,
	getMember,
	leaveGuild,
} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {UserRepository} from '@app/api/user/repositories/UserRepository';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {
	INSTANCE_SCOPE,
	NAMEPLATE_FLAGS,
	NAMEPLATE_HEIGHT,
	NAMEPLATE_WIDTH,
} from '@fluxer/constants/src/CosmeticsConstants';
import {GuildFeatures} from '@fluxer/constants/src/GuildConstants';
import type {
	CosmeticsEverywhereResponse,
	PersonalNameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const CLEAR_TASK = 'clearNameplateWearers';
const INSTANCE_BANNER = 1420000000000000501n;
const SOURCE_BANNER = 1420000000000000601n;
const OTHER_INSTANCE_BANNER = 1420000000000000502n;
const FONT_ID = 1420000000000000701n;

async function still(): Promise<string> {
	const png = await sharp({
		create: {width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT, channels: 3, background: {r: 220, g: 30, b: 30}},
	})
		.png()
		.toBuffer();
	return `data:image/png;base64,${png.toString('base64')}`;
}

/** `owner` owns every community; `wearer` is a member of `source` (which owns `SOURCE_BANNER`) and of `home`. */
interface World {
	owner: TestAccount;
	wearer: TestAccount;
	source: GuildResponse;
	home: GuildResponse;
}

describe('Cosmetics default: "Use in all communities" is a standing choice (#1541)', () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
	const fonts = new CosmeticFontRepository();
	const guilds = new GuildRepository();
	const defaults = new CosmeticsDefaultRepository();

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

	async function setStoredFlags(guild: GuildResponse, flags: number) {
		const id = createGuildID(BigInt(guild.id));
		const current = await guilds.findUnique(id);
		await guilds.upsertPartial(id, {nameplate_flags: flags}, current!.toRow());
	}

	async function block(guild: GuildResponse, nameplateId: bigint) {
		await createBuilder(harness, world.owner.token)
			.put(`/guilds/${guild.id}/nameplate-blocklist`)
			.body({nameplate_ids: [nameplateId.toString()]})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	function memberAdds(dispatchGuild: ReturnType<typeof vi.spyOn>, guild: GuildResponse) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_ADD' && params.guildId.toString() === guild.id)
			.map((params) => params.data as GuildMemberResponse);
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>, guild: GuildResponse) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE' && params.guildId.toString() === guild.id);
	}

	test('joining_by_invite_after_all_communities_wears_the_banner_and_member_add_carries_it', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString(), name_font_id: FONT_ID.toString()});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		await join(later);

		const member = await stored(later);
		expect(member?.nameplateId).toBe(INSTANCE_BANNER);
		expect(member?.nameFontId).toBe(FONT_ID);
		// Other members' rows update from GUILD_MEMBER_ADD alone: it already carries the cosmetics, and no
		// GUILD_MEMBER_UPDATE follows.
		const adds = memberAdds(dispatchGuild, later);
		expect(adds).toHaveLength(1);
		expect(adds[0]!.cosmetics?.nameplate).toEqual({id: INSTANCE_BANNER.toString(), asset: '1f2e3d4c'});
		expect(adds[0]!.cosmetics?.name_font?.id).toBe(FONT_ID.toString());
		expect(memberUpdates(dispatchGuild, later)).toHaveLength(0);
		expect((await payload(later)).cosmetics?.nameplate?.id).toBe(INSTANCE_BANNER.toString());
		// Indexed like any wear, so deleting or blocking the banner reaches this membership too.
		const wearers = await nameplates.listWearers(INSTANCE_BANNER, undefined, 50);
		expect(wearers.map((row) => row.guild_id.toString())).toContain(later.id);
	});

	test('creating_a_community_wears_the_default', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()});
		const created = await createGuild(harness, world.wearer.token, 'My Own');
		expect((await stored(created))?.nameplateId).toBe(INSTANCE_BANNER);
		expect((await payload(created, world.wearer, world.wearer)).cosmetics?.nameplate?.id).toBe(
			INSTANCE_BANNER.toString(),
		);
	});

	test('rejoining_after_leaving_wears_the_default_again', async () => {
		const later = await createGuild(harness, world.owner.token, 'Left And Back');
		await join(later);
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()});
		await putMine(later, {nameplate_id: OTHER_INSTANCE_BANNER.toString()});
		await leaveGuild(harness, world.wearer.token, later.id);
		await drain();
		await join(later);
		expect((await stored(later))?.nameplateId).toBe(INSTANCE_BANNER);
	});

	test('without_all_communities_a_new_membership_wears_nothing', async () => {
		await putMine(world.home, {nameplate_id: INSTANCE_BANNER.toString()});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		const member = await stored(later);
		expect(member?.nameplateId).toBeNull();
		expect(member?.nameFontId).toBeNull();
		expect(await defaults.get(BigInt(world.wearer.userId))).toBeNull();
	});

	test('a_per_community_change_afterwards_sticks', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		await putMine(later, {nameplate_id: OTHER_INSTANCE_BANNER.toString()});
		// Another membership made afterwards does not touch the first one.
		const third = await createGuild(harness, world.owner.token, 'Third');
		await join(third);
		expect((await stored(later))?.nameplateId).toBe(OTHER_INSTANCE_BANNER);
		expect((await stored(third))?.nameplateId).toBe(INSTANCE_BANNER);
		// Nor does the default change when a single community's choice changes.
		expect((await defaults.get(BigInt(world.wearer.userId)))?.nameplate_id).toBe(INSTANCE_BANNER);
	});

	test('removing_everywhere_clears_that_field_of_the_default_only', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString(), name_font_id: FONT_ID.toString()});
		await everywhere({nameplate_id: null});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		const member = await stored(later);
		expect(member?.nameplateId).toBeNull();
		expect(member?.nameFontId).toBe(FONT_ID);
		await everywhere({name_font_id: null});
		// Nothing left: the row goes.
		expect(await defaults.get(BigInt(world.wearer.userId))).toBeNull();
	});

	test('the_latest_all_communities_choice_is_the_default', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()});
		await everywhere({nameplate_id: OTHER_INSTANCE_BANNER.toString()});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.nameplateId).toBe(OTHER_INSTANCE_BANNER);
	});

	test('a_community_that_blocks_the_banner_gets_the_other_fields', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString(), name_font_id: FONT_ID.toString()});
		const later = await createGuild(harness, world.owner.token, 'Blocks It');
		await block(later, INSTANCE_BANNER);
		await join(later);
		const member = await stored(later);
		expect(member?.nameplateId).toBeNull();
		expect(member?.nameFontId).toBe(FONT_ID);
	});

	test('a_community_banner_follows_while_the_user_is_in_its_source', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.nameplateId).toBe(SOURCE_BANNER);
		const shown = (await payload(later)).cosmetics?.nameplate;
		// The image only: no source community in the payload.
		expect(shown).toEqual({id: SOURCE_BANNER.toString(), asset: '1f2e3d4c'});
	});

	test('a_community_banner_does_not_follow_once_its_source_is_left', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString(), name_font_id: FONT_ID.toString()});
		await leaveGuild(harness, world.wearer.token, world.source.id);
		await drain();
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		const member = await stored(later);
		expect(member?.nameplateId).toBeNull();
		expect(member?.nameFontId).toBe(FONT_ID);
	});

	test('a_flag_default_is_worn_and_a_community_hiding_flags_stores_but_does_not_show_it', async () => {
		await everywhere({flag: 'CA-QC'});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.flagBanner).toBe('CA-QC');
		expect((await payload(later)).cosmetics?.flag).toBe('CA-QC');

		const hiding = await createGuild(harness, world.owner.token, 'Hides Flags');
		await setStoredFlags(hiding, NAMEPLATE_FLAGS.HIDE_FLAGS);
		await join(hiding);
		expect((await stored(hiding))?.flagBanner).toBe('CA-QC');
		expect((await payload(hiding)).cosmetics?.flag).toBeUndefined();
	});

	test('a_personal_banner_default_follows_and_a_community_hiding_them_shows_the_fallback', async () => {
		const mine = await createBuilder<PersonalNameplateResponse>(harness, world.wearer.token)
			.post('/users/@me/nameplates')
			.body({image: await still()})
			.expect(HTTP_STATUS.OK)
			.execute();
		await everywhere({personal_nameplate_id: mine.id, nameplate_id: INSTANCE_BANNER.toString()});
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.personalNameplateId?.toString()).toBe(mine.id);
		expect((await payload(later)).cosmetics?.nameplate?.personal).toBe(true);

		const hiding = await createGuild(harness, world.owner.token, 'Hides Personal');
		await setStoredFlags(hiding, NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES);
		await join(hiding);
		expect((await stored(hiding))?.personalNameplateId?.toString()).toBe(mine.id);
		expect((await payload(hiding)).cosmetics?.nameplate).toEqual({
			id: INSTANCE_BANNER.toString(),
			asset: '1f2e3d4c',
		});
	});

	test('a_deleted_personal_banner_is_not_worn_by_a_later_membership', async () => {
		const mine = await createBuilder<PersonalNameplateResponse>(harness, world.wearer.token)
			.post('/users/@me/nameplates')
			.body({image: await still()})
			.expect(HTTP_STATUS.OK)
			.execute();
		await everywhere({personal_nameplate_id: mine.id});
		await createBuilder(harness, world.wearer.token)
			.delete('/users/@me/nameplates/0')
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await drain();
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.personalNameplateId).toBeNull();
	});

	test('a_membership_made_between_the_answer_and_the_job_is_written', async () => {
		const later = await createGuild(harness, world.owner.token, 'Joined Meanwhile');
		await createBuilder<CosmeticsEverywhereResponse>(harness, world.wearer.token)
			.put('/users/@me/cosmetics/everywhere')
			.body({nameplate_id: INSTANCE_BANNER.toString()})
			.expect(202)
			.execute();
		await join(later);
		await drain();
		expect((await stored(later))?.nameplateId).toBe(INSTANCE_BANNER);
	});

	test('a_failing_default_never_refuses_the_join', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()});
		vi.spyOn(CosmeticsDefaultRepository.prototype, 'get').mockRejectedValue(new Error('database down'));
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		const member = await stored(later);
		expect(member).not.toBeNull();
		expect(member?.nameplateId).toBeNull();
	});
	test('leaving_the_source_takes_its_banner_off_the_default_for_good', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString(), name_font_id: FONT_ID.toString()});
		expect((await stored(world.home))?.nameplateId).toBe(SOURCE_BANNER);
		await leaveGuild(harness, world.wearer.token, world.source.id);
		await drain();
		// Off everywhere it was worn outside the source, and off the standing choice; the font stays.
		expect((await stored(world.home))?.nameplateId).toBeNull();
		const left = await defaults.get(BigInt(world.wearer.userId));
		expect(left?.nameplate_id).toBeNull();
		expect(left?.name_font_id).toBe(FONT_ID);
		// Coming back to the source does not bring it back: the user chooses it again.
		await join(world.source);
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.nameplateId).toBeNull();
		expect((await stored(later))?.nameFontId).toBe(FONT_ID);
	});

	test('being_kicked_from_the_source_takes_its_banner_off_the_default', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.source.id}/members/${world.wearer.userId}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await drain();
		expect((await stored(world.home))?.nameplateId).toBeNull();
		expect(await defaults.get(BigInt(world.wearer.userId))).toBeNull();
	});

	test('leaving_another_community_keeps_a_community_banner_default', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		await leaveGuild(harness, world.wearer.token, world.home.id);
		await drain();
		expect((await defaults.get(BigInt(world.wearer.userId)))?.nameplate_id).toBe(SOURCE_BANNER);
	});

	test('a_community_banner_deleted_by_its_community_is_not_worn_by_a_later_membership', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.source.id}/nameplates/${SOURCE_BANNER}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await drain();
		expect((await stored(world.home))?.nameplateId).toBeNull();
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		expect((await stored(later))?.nameplateId).toBeNull();
	});

	test('a_viewer_outside_the_source_sees_the_image_only', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		const outsider = await account();
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		await join(later);
		await join(later, outsider);
		const seen = await payload(later, world.wearer, outsider);
		expect(seen.cosmetics).toEqual({nameplate: {id: SOURCE_BANNER.toString(), asset: '1f2e3d4c'}, name_font: null});
		expect(JSON.stringify(seen)).not.toContain(world.source.id);
		// The source's banner list stays members-only.
		await createBuilder(harness, outsider.token)
			.get(`/guilds/${world.source.id}/nameplates`)
			.expect(HTTP_STATUS.NOT_FOUND)
			.execute();
	});
	test('a_source_made_unavailable_hides_its_banner_elsewhere_until_lifted', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString()});
		const id = createGuildID(BigInt(world.source.id));
		const before = await guilds.findUnique(id);
		await guilds.upsertPartial(
			id,
			{features: new Set([...before!.features, GuildFeatures.UNAVAILABLE_FOR_EVERYONE])},
			before!.toRow(),
		);
		clearMemberCosmeticsCacheForTesting();
		// Kept on the member row (nothing written), but shown nowhere outside the source.
		expect((await stored(world.home))?.nameplateId).toBe(SOURCE_BANNER);
		expect((await payload(world.home)).cosmetics?.nameplate ?? null).toBeNull();
		const during = await guilds.findUnique(id);
		await guilds.upsertPartial(id, {features: before!.features}, during!.toRow());
		clearMemberCosmeticsCacheForTesting();
		expect((await payload(world.home)).cosmetics?.nameplate?.id).toBe(SOURCE_BANNER.toString());
	});
	test('a_set_everywhere_racing_the_leave_does_not_keep_the_banner_on_the_default', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString(), name_font_id: FONT_ID.toString()});
		const userId = BigInt(world.wearer.userId);
		// A "set everywhere" whose wear check passed before the leave records the default again after the job's
		// first clear, while the walk is running.
		const original = CosmeticsService.prototype.clearWornCosmetics;
		let raced = false;
		vi.spyOn(CosmeticsService.prototype, 'clearWornCosmetics').mockImplementation(async function (
			this: CosmeticsService,
			...args: Parameters<CosmeticsService['clearWornCosmetics']>
		) {
			if (!raced) {
				raced = true;
				await defaults.put({
					user_id: userId,
					nameplate_id: SOURCE_BANNER,
					nameplate_source_guild_id: BigInt(world.source.id),
					name_font_id: FONT_ID,
					updated_at: new Date(),
				});
			}
			return original.apply(this, args);
		});
		await leaveGuild(harness, world.wearer.token, world.source.id);
		await drain();
		expect(raced).toBe(true);
		const left = await defaults.get(userId);
		expect(left?.nameplate_id).toBeNull();
		expect(left?.name_font_id).toBe(FONT_ID);
	});
	test('creating_a_community_from_a_template_wears_the_default', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()});
		const created = await createBuilder<GuildResponse>(harness, world.wearer.token)
			.post('/guilds')
			.body({
				name: 'From A Template',
				template: {
					name: 'Template Source',
					description: null,
					verification_level: 0,
					default_message_notifications: 0,
					explicit_content_filter: 0,
					system_channel_id: 2001,
					afk_timeout: 300,
					system_channel_flags: 0,
					roles: [{id: 1, name: '@everyone', permissions: '0'}],
					channels: [{id: 2001, type: 0, name: 'general', position: 0}],
				},
			})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect((await stored(created))?.nameplateId).toBe(INSTANCE_BANNER);
	});

	test('a_join_during_the_request_before_its_answer_is_written_by_the_job', async () => {
		// The membership is made after the request listed the user's communities and before the default exists, so
		// neither the join (no default yet) nor the first list covers it: only the second list does.
		const later = await createGuild(harness, world.owner.token, 'Joined During The Request');
		const original = UserRepository.prototype.getUserGuildIds;
		let joined = false;
		vi.spyOn(UserRepository.prototype, 'getUserGuildIds').mockImplementation(async function (
			this: UserRepository,
			...args: Parameters<UserRepository['getUserGuildIds']>
		) {
			const ids = await original.apply(this, args);
			if (!joined) {
				joined = true;
				await join(later);
			}
			return ids;
		});
		const answer = await everywhere({nameplate_id: INSTANCE_BANNER.toString()});
		expect(joined).toBe(true);
		// Counted from the first list; the job covers the community joined meanwhile.
		expect(answer.guild_count).toBe(2);
		expect((await stored(later))?.nameplateId).toBe(INSTANCE_BANNER);
	});
});
