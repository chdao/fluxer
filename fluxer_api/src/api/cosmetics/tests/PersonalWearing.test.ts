// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CLEAR_BATCH_SIZE} from '@app/api/cosmetics/CosmeticsCleanup';
import {APPLY_COSMETICS_EVERYWHERE_TASK, parseApplyEverywhereJob} from '@app/api/cosmetics/CosmeticsEverywhere';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import {WearCheck} from '@app/api/cosmetics/WearCheck';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {
	acceptInvite,
	addMemberRole,
	createChannelInvite,
	createGuild,
	createRole,
	leaveGuild,
} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {
	getCosmeticFontRepository,
	getCosmeticsService,
	getGuildRepository,
	getUserRepository,
} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {createTestWorkerHelpers, SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {
	INSTANCE_SCOPE,
	NAMEPLATE_FLAGS,
	NAMEPLATE_HEIGHT,
	NAMEPLATE_WIDTH,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import {
	type CosmeticsEverywhereResponse,
	CosmeticsEverywhereResponse as CosmeticsEverywhereResponseSchema,
	type MyGuildCosmeticsResponse,
	MyGuildCosmeticsResponse as MyGuildCosmeticsResponseSchema,
	type PersonalNameplateListResponse,
	type PersonalNameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildAuditLogListResponse} from '@fluxer/schema/src/domains/guild/GuildAuditLogSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/personal_nameplates');
const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const CLEAR_TASK = 'clearNameplateWearers';
const INSTANCE_NAMEPLATE_ID = 1420000000000000501n;
const COMMUNITY_NAMEPLATE_ID = 1420000000000000601n;
const MADE_UP_ID = 1445000000000000999n;

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8')) as T;
}

type Rgb = readonly [number, number, number];
const RED: Rgb = [220, 30, 30];
const BLUE: Rgb = [30, 60, 220];

async function still(colour: Rgb): Promise<string> {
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

interface World {
	owner: TestAccount;
	/** Wears their own personal banner; a member of `guild` and of every `targets` community. */
	wearer: TestAccount;
	/** A member of `guild` with a personal banner of their own. */
	other: TestAccount;
	/** A member of `guild` whose role grants `MANAGE_NICKNAMES`. */
	moderator: TestAccount;
	guild: GuildResponse;
	/** Further communities of the wearer, owned by `owner`. */
	targets: Array<GuildResponse>;
	/** The wearer's banner in slot 0. */
	banner: PersonalNameplateResponse;
	/** The other user's banner in their slot 0. */
	othersBanner: PersonalNameplateResponse;
}

describe('Personal banners: wearing, the fallback, the reset, your own choices', () => {
	// Lesson b over this file: no log line pairs a user with a personal banner (checked by the last test).
	const logs = new PersonalLogAudit();
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
	const personal = new PersonalNameplateRepository();
	const guilds = new GuildRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		logs.install();
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		clearPersonalNameplateCacheForTesting();
		worker = new SyncTaskWorkerService(
			{[APPLY_COSMETICS_EVERYWHERE_TASK]: applyCosmeticsEverywhere, [CLEAR_TASK]: clearNameplateWearers},
			{deferred: true},
		);
		setInjectedWorkerService(worker);
		world = await createWorld();
		await nameplates.create(nameplateRow(INSTANCE_SCOPE, INSTANCE_NAMEPLATE_ID));
		await nameplates.create(nameplateRow(BigInt(world.guild.id), COMMUNITY_NAMEPLATE_ID));
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	function nameplateRow(guildId: bigint, id: bigint): NameplateRow {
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

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	async function join(guild: GuildResponse, owner: TestAccount, member: TestAccount) {
		const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
	}

	function upload(member: TestAccount, image: string) {
		return createBuilder<PersonalNameplateResponse>(harness, member.token)
			.post('/users/@me/nameplates')
			.body({image})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const guild = await createGuild(harness, owner.token, 'Banner Club');
		const wearer = await account();
		const other = await account();
		const moderator = await account();
		for (const member of [wearer, other, moderator]) await join(guild, owner, member);
		const role = await createRole(harness, owner.token, guild.id, {
			name: 'Moderators',
			permissions: Permissions.MANAGE_NICKNAMES.toString(),
		});
		await addMemberRole(harness, owner.token, guild.id, moderator.userId, role.id);
		const targets: Array<GuildResponse> = [];
		for (let index = 1; index <= 3; index++) {
			const target = await createGuild(harness, owner.token, `Target ${index}`);
			await join(target, owner, wearer);
			targets.push(target);
		}
		const banner = await upload(wearer, await still(RED));
		const othersBanner = await upload(other, await still(BLUE));
		return {owner, wearer, other, moderator, guild, targets, banner, othersBanner};
	}

	const bannerId = () => BigInt(world.banner.id);

	function wear(body: Record<string, unknown>, member = world.wearer, guild = world.guild) {
		return createBuilder<GuildMemberResponse>(harness, member.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body);
	}

	function reset(body: Record<string, unknown> = {}, target = world.wearer) {
		return createBuilder(harness, world.moderator.token)
			.delete(`/guilds/${world.guild.id}/members/${target.userId}/cosmetics`)
			.body(body);
	}

	function everywhere(body: Record<string, unknown>, member = world.wearer) {
		return createBuilder<CosmeticsEverywhereResponse>(harness, member.token)
			.put('/users/@me/cosmetics/everywhere')
			.body(body);
	}

	function myCosmetics(guild = world.guild, member = world.wearer) {
		return createBuilder<MyGuildCosmeticsResponse>(harness, member.token).get(
			`/guilds/${guild.id}/members/@me/cosmetics`,
		);
	}

	async function stored(guild = world.guild, member = world.wearer) {
		return guilds.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	async function setFlags(guild: GuildResponse, flags: number) {
		const id = createGuildID(BigInt(guild.id));
		const current = await guilds.findUnique(id);
		await guilds.upsertPartial(id, {nameplate_flags: flags}, current!.toRow());
	}

	async function block(guild: GuildResponse, ids: Array<bigint>) {
		await createBuilder(harness, world.owner.token)
			.put(`/guilds/${guild.id}/nameplate-blocklist`)
			.body({nameplate_ids: ids.map((id) => id.toString())})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function setTraits(target: TestAccount, traits: Array<string>): Promise<void> {
		const admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
		]);
		await createBuilder(harness, admin.token)
			.put(`/admin/users/${target.userId}/traits`)
			.body({traits})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	/** `nameplate_wearers` rows of one banner, as `guild:user`. */
	async function wearers(nameplateId: bigint): Promise<Array<string>> {
		const rows = await nameplates.listWearers(nameplateId, undefined, CLEAR_BATCH_SIZE);
		return rows.map((row) => `${row.guild_id}:${row.user_id}`).sort();
	}

	/** `guild_personal_nameplate_wearers` rows of one community, as `user:banner`. */
	async function guildWearers(guild = world.guild): Promise<Array<string>> {
		const rows = await personal.listGuildWearers(createGuildID(BigInt(guild.id)));
		return rows.map((row) => `${row.user_id}:${row.nameplate_id}`).sort();
	}

	const here = (member = world.wearer, guild = world.guild) => `${guild.id}:${member.userId}`;

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE')
			.map((params) => ({guildId: params.guildId.toString(), data: params.data as GuildMemberResponse}));
	}

	async function auditLog(actionType: AuditLogActionType): Promise<GuildAuditLogListResponse> {
		return createBuilder<GuildAuditLogListResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${actionType}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function wearBoth() {
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), personal_nameplate_id: world.banner.id})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	test('wear_own_personal_banner_here', async () => {
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const member = await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
		expect(member.cosmetics?.nameplate).toEqual({id: world.banner.id, asset: world.banner.asset, personal: true});
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(1);
		expect(updates[0]!.guildId).toBe(world.guild.id);
		expect(updates[0]!.data.cosmetics?.nameplate?.personal).toBe(true);
		expect(await wearers(bannerId())).toEqual([here()]);
		expect(await guildWearers()).toEqual([`${world.wearer.userId}:${world.banner.id}`]);
		expect((await stored())?.personalNameplateId).toBe(bannerId());
		// The community slot is untouched.
		expect((await stored())?.nameplateId).toBeNull();
	});

	test('another_users_id_answers_unknown_nameplate', async () => {
		const answers = [];
		for (const id of [world.othersBanner.id, COMMUNITY_NAMEPLATE_ID.toString(), MADE_UP_ID.toString()]) {
			const {response, json} = await wear({personal_nameplate_id: id}).executeRaw();
			expect(response.status, id).toBe(HTTP_STATUS.NOT_FOUND);
			answers.push(json);
		}
		expect((answers[0] as unknown as {code: string}).code).toBe(APIErrorCodes.UNKNOWN_NAMEPLATE);
		expect(answers[1]).toEqual(answers[0]);
		expect(answers[2]).toEqual(answers[0]);
		// An instance banner's id is not a personal banner either.
		await wear({personal_nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		expect((await stored())?.personalNameplateId).toBeNull();
		expect(await wearers(BigInt(world.othersBanner.id))).toEqual([]);
		expect(await guildWearers()).toEqual([]);
	});

	test('feature_off_is_missing_permissions_first', async () => {
		const restore = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		try {
			// Checked before the id is looked at: another user's id answers the same.
			for (const id of [world.banner.id, world.othersBanner.id, MADE_UP_ID.toString()]) {
				await wear({personal_nameplate_id: id})
					.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
					.execute();
			}
		} finally {
			await restore();
		}
	});

	test('slot_beyond_limit_is_missing_permissions', async () => {
		const two = await setLimitOverride(harness, {max_personal_nameplates: 2});
		const second = await upload(world.wearer, await still(BLUE));
		expect(second.slot).toBe(1);
		await wear({personal_nameplate_id: second.id}).expect(HTTP_STATUS.OK).execute();
		await two();
		// Back to the default 1: slot 1 is beyond it, slot 0 is not.
		await wear({personal_nameplate_id: second.id})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
		const zero = await setLimitOverride(harness, {max_personal_nameplates: 0});
		try {
			await wear({personal_nameplate_id: world.banner.id}, world.wearer, world.targets[0])
				.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
				.execute();
		} finally {
			await zero();
		}
	});

	test('trait_is_missing_permissions', async () => {
		await setTraits(world.wearer, [UserTraits.NO_PERSONAL_NAMEPLATES]);
		await wear({personal_nameplate_id: world.banner.id})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await everywhere({personal_nameplate_id: world.banner.id})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		// The trait stops personal banners only.
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		expect((await stored())?.personalNameplateId).toBeNull();
	});

	test('blocked_here_is_nameplate_blocked_in_guild', async () => {
		await block(world.guild, [bannerId()]);
		await wear({personal_nameplate_id: world.banner.id})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
		// Another community does not block it.
		await wear({personal_nameplate_id: world.banner.id}, world.wearer, world.targets[0])
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(await wearers(bannerId())).toEqual([here(world.wearer, world.targets[0])]);
	});

	test('save_in_hiding_community_is_stored_and_answer_shows_fallback', async () => {
		await setFlags(world.guild, NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES);
		const member = await wear({
			nameplate_id: INSTANCE_NAMEPLATE_ID.toString(),
			personal_nameplate_id: world.banner.id,
		})
			.expect(HTTP_STATUS.OK)
			.execute();
		// Stored, not displayed: the answer shows the fallback.
		expect(member.cosmetics?.nameplate).toEqual({id: INSTANCE_NAMEPLATE_ID.toString(), asset: '1f2e3d4c'});
		expect((await stored())?.personalNameplateId).toBe(bannerId());
		expect(await guildWearers()).toEqual([`${world.wearer.userId}:${world.banner.id}`]);
		// With no fallback, nothing is shown.
		const bare = await wear({nameplate_id: null}).expect(HTTP_STATUS.OK).execute();
		expect('cosmetics' in bare).toBe(false);
		expect((await stored())?.personalNameplateId).toBe(bannerId());
	});

	test('personal_and_community_choice_in_one_save_counts_once', async () => {
		const restore = await setLimitOverride(harness, {member_cosmetics_saves_per_minute: 2});
		try {
			const both = {nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), personal_nameplate_id: world.banner.id};
			await wear(both).header(ENABLE_RATE_LIMITS, 'true').expect(HTTP_STATUS.OK).execute();
			// The save that counted once applied the personal field too.
			expect((await stored())?.personalNameplateId).toBe(bannerId());
			await wear({nameplate_id: null, personal_nameplate_id: null})
				.header(ENABLE_RATE_LIMITS, 'true')
				.expect(HTTP_STATUS.OK)
				.execute();
			await wear(both).header(ENABLE_RATE_LIMITS, 'true').expect(429).execute();
		} finally {
			await restore();
		}
	});

	test('taking_off_is_always_allowed', async () => {
		const takeOff = async () => {
			await wear({personal_nameplate_id: null}).expect(HTTP_STATUS.OK).execute();
			expect((await stored())?.personalNameplateId).toBeNull();
			expect(await wearers(bannerId())).toEqual([]);
			expect(await guildWearers()).toEqual([]);
		};
		await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
		const zero = await setLimitOverride(harness, {max_personal_nameplates: 0});
		await takeOff();
		await zero();

		await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
		await setTraits(world.wearer, [UserTraits.NO_PERSONAL_NAMEPLATES]);
		await takeOff();
		await setTraits(world.wearer, []);

		await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
		const off = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		try {
			await takeOff();
		} finally {
			await off();
		}
	});

	test('everywhere_counts_skipped_and_hidden', async () => {
		const [t1, t2, t3] = world.targets;
		await block(t1!, [bannerId()]);
		await setFlags(t2!, NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES);
		worker.clear();
		const answer = await everywhere({personal_nameplate_id: world.banner.id}).expect(202).execute();
		expect(answer).toEqual({guild_count: 3, skipped_count: 1, hidden_count: 1});
		expect(worker.byTask(APPLY_COSMETICS_EVERYWHERE_TASK)).toHaveLength(1);
		await drain();
		// The hiding community is written too: the choice is stored, not displayed.
		for (const guild of [world.guild, t2!, t3!]) {
			expect((await stored(guild))?.personalNameplateId, guild.name).toBe(bannerId());
		}
		expect((await stored(t1!))?.personalNameplateId).toBeNull();
		expect(await wearers(bannerId())).toEqual([here(), here(world.wearer, t2!), here(world.wearer, t3!)].sort());
		// A choice without a personal banner hides nowhere.
		const plain = await everywhere({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(202).execute();
		expect(plain).toEqual({guild_count: 4, skipped_count: 0, hidden_count: 0});
		const off = await everywhere({personal_nameplate_id: null}).expect(202).execute();
		expect(off).toEqual({guild_count: 4, skipped_count: 0, hidden_count: 0});
		await drain();
	});

	test('everywhere_answer_matches_fixture', async () => {
		// Six communities: one blocks the banner, one of the five written hides personal banners.
		for (const name of ['Target 4', 'Target 5']) {
			const target = await createGuild(harness, world.owner.token, name);
			await join(target, world.owner, world.wearer);
			world.targets.push(target);
		}
		await block(world.targets[0]!, [bannerId()]);
		await setFlags(world.targets[1]!, NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES);
		const answer = await everywhere({personal_nameplate_id: world.banner.id}).expect(202).execute();
		const expected = CosmeticsEverywhereResponseSchema.parse(fixture('everywhere_answer.json'));
		expect(answer).toEqual(expected);
		await drain();
	});

	test('everywhere_job_carries_the_slot_not_the_id', async () => {
		worker.clear();
		await everywhere({personal_nameplate_id: world.banner.id}).expect(202).execute();
		const jobs = worker.byTask(APPLY_COSMETICS_EVERYWHERE_TASK);
		expect(jobs).toHaveLength(1);
		const payload = jobs[0]!.payload as Record<string, unknown>;
		expect(payload.personalSlot).toBe(world.banner.slot);
		expect(payload.userId).toBe(world.wearer.userId);
		// No value of the payload, at any depth, is the banner id (lesson b).
		const values: Array<unknown> = [];
		const walk = (value: unknown) => {
			if (value && typeof value === 'object') Object.values(value).forEach(walk);
			else values.push(value);
		};
		walk(payload);
		expect(values.map(String)).not.toContain(world.banner.id);
		expect(JSON.stringify(payload)).not.toContain(world.banner.id);
		// Taking it off everywhere carries a null slot.
		worker.clear();
		await everywhere({personal_nameplate_id: null}).expect(202).execute();
		expect(worker.byTask(APPLY_COSMETICS_EVERYWHERE_TASK)[0]!.payload).toMatchObject({personalSlot: null});
		worker.clear();
	});

	test('everywhere_job_resolves_the_slot_and_writes_every_community', async () => {
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await everywhere({personal_nameplate_id: world.banner.id}).expect(202).execute();
		await drain();
		for (const guild of [world.guild, ...world.targets]) {
			expect((await stored(guild))?.personalNameplateId).toBe(bannerId());
			expect(await guildWearers(guild)).toEqual([`${world.wearer.userId}:${world.banner.id}`]);
		}
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(4);
		for (const update of updates) expect(update.data.cosmetics?.nameplate?.personal).toBe(true);
		// A later choice in one community supersedes the request there, as for the other fields.
		await wear({personal_nameplate_id: null}).expect(HTTP_STATUS.OK).execute();
		const job = await everywhereJobFor({personal_nameplate_id: world.banner.id});
		await wear({personal_nameplate_id: null}, world.wearer, world.targets[0]).expect(HTTP_STATUS.OK).execute();
		await job();
		expect((await stored(world.targets[0]!))?.personalNameplateId).toBeNull();
		expect((await stored())?.personalNameplateId).toBe(bannerId());
	});

	/** Answers a "set everywhere" request and takes its job off the queue, to run by hand. */
	async function everywhereJobFor(body: Record<string, unknown>, member = world.wearer) {
		worker.clear();
		await everywhere(body, member).expect(202).execute();
		const jobs = worker.pending.filter((job) => job.taskType === APPLY_COSMETICS_EVERYWHERE_TASK);
		expect(jobs).toHaveLength(1);
		worker.clear();
		const payload = jobs[0]!.payload;
		return Object.assign(() => applyCosmeticsEverywhere(payload, createTestWorkerHelpers()), {payload});
	}

	test('everywhere_job_refuses_a_slot_deleted_since_the_202', async () => {
		const job = await everywhereJobFor({personal_nameplate_id: world.banner.id, name_font_id: null});
		await createBuilder(harness, world.wearer.token)
			.delete(`/users/@me/nameplates/${world.banner.slot}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// The deletion's own job (Task 9) is not what refuses the write.
		worker.clear();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const slotReads = vi.spyOn(PersonalNameplateRepository.prototype, 'getSlot');
		const result = await getCosmeticsService().applyCosmeticsEverywhere(parseApplyEverywhereJob(job.payload));
		// Refused in every community, the font included: the write is refused whole, as a failed wear check is.
		expect(result).toMatchObject({applied: 0, refused: 4, superseded: 0});
		// The slot is read once for the whole job.
		expect(slotReads).toHaveBeenCalledTimes(1);
		for (const guild of [world.guild, ...world.targets]) {
			expect((await stored(guild))?.personalNameplateId).toBeNull();
		}
		expect(await wearers(bannerId())).toEqual([]);
		expect(memberUpdates(dispatchGuild)).toEqual([]);

		// A slot that never held a banner is refused the same way, before any wear check.
		const other = await everywhereJobFor({personal_nameplate_id: world.othersBanner.id}, world.other);
		const checkWear = vi.spyOn(WearCheck.prototype, 'checkWear');
		const missing = {...(other.payload as Record<string, unknown>), personalSlot: 3};
		expect(await getCosmeticsService().applyCosmeticsEverywhere(parseApplyEverywhereJob(missing))).toMatchObject({
			applied: 0,
			refused: 1,
		});
		expect(checkWear).not.toHaveBeenCalled();
		expect((await stored(world.guild, world.other))?.personalNameplateId).toBeNull();
	});

	test('moderator_reset_nameplate_clears_both_slots', async () => {
		await wearBoth();
		await reset({nameplate: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		const member = await stored();
		expect(member?.nameplateId).toBeNull();
		expect(member?.personalNameplateId).toBeNull();
		expect(await wearers(bannerId())).toEqual([]);
		expect(await wearers(INSTANCE_NAMEPLATE_ID)).toEqual([]);
		expect(await guildWearers()).toEqual([]);

		// The empty body too.
		await wearBoth();
		await reset().expect(HTTP_STATUS.NO_CONTENT).execute();
		expect((await stored())?.personalNameplateId).toBeNull();
		expect((await stored())?.nameplateId).toBeNull();
	});

	test('moderator_reset_personal_clears_only_personal', async () => {
		await wearBoth();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await reset({personal_nameplate: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		const member = await stored();
		expect(member?.personalNameplateId).toBeNull();
		expect(member?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		expect(await wearers(bannerId())).toEqual([]);
		expect(await wearers(INSTANCE_NAMEPLATE_ID)).toEqual([here()]);
		expect(await guildWearers()).toEqual([]);
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(1);
		expect(updates[0]!.data.cosmetics?.nameplate).toEqual({id: INSTANCE_NAMEPLATE_ID.toString(), asset: '1f2e3d4c'});
		// The other user's personal choice is the moderator's to reset only below them.
		await reset({personal_nameplate: true}, world.owner)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
	});

	test('reset_audit_names_personal_nameplate_id', async () => {
		await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
		await reset({personal_nameplate: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		const log = await auditLog(AuditLogActionType.MEMBER_UPDATE);
		const entries = log.audit_log_entries.filter((entry) => entry.target_id === world.wearer.userId);
		expect(entries).toHaveLength(1);
		const change = entries[0]!.changes?.find((item) => item.key === 'personal_nameplate_id');
		expect(change).toMatchObject({old_value: world.banner.id});
		expect(change?.new_value ?? null).toBeNull();
		// Nothing left to take off: nothing is recorded.
		await reset({personal_nameplate: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		const again = await auditLog(AuditLogActionType.MEMBER_UPDATE);
		expect(again.audit_log_entries.filter((entry) => entry.target_id === world.wearer.userId)).toHaveLength(1);
	});

	test('clear_patch_matches_personal', async () => {
		await wearBoth();
		const outcome = await getCosmeticsService().clearWornCosmetics(
			BigInt(world.guild.id),
			BigInt(world.wearer.userId),
			{nameplateId: bannerId()},
		);
		expect(outcome).toBe('cleared');
		expect((await stored())?.personalNameplateId).toBeNull();
		expect((await stored())?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		expect(await wearers(bannerId())).toEqual([]);
		expect(await guildWearers()).toEqual([]);

		// The existing `blocked` job clears the personal slot with no new kind.
		await wearBoth();
		await block(world.guild, [bannerId()]);
		await drain();
		expect((await stored())?.personalNameplateId).toBeNull();
		expect((await stored())?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		expect(await wearers(bannerId())).toEqual([]);
	});

	test('index_rows_follow_every_write', async () => {
		const two = await setLimitOverride(harness, {max_personal_nameplates: 2});
		try {
			const second = await upload(world.wearer, await still(BLUE));
			const row = (id: string) => [`${world.wearer.userId}:${id}`];
			await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
			expect(await wearers(bannerId())).toEqual([here()]);
			expect(await guildWearers()).toEqual(row(world.banner.id));

			await wear({personal_nameplate_id: second.id}).expect(HTTP_STATUS.OK).execute();
			expect(await wearers(bannerId())).toEqual([]);
			expect(await wearers(BigInt(second.id))).toEqual([here()]);
			expect(await guildWearers()).toEqual(row(second.id));

			// A save of another field leaves the personal rows alone.
			await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
			expect(await guildWearers()).toEqual(row(second.id));

			await wear({personal_nameplate_id: null}).expect(HTTP_STATUS.OK).execute();
			expect(await wearers(BigInt(second.id))).toEqual([]);
			expect(await guildWearers()).toEqual([]);
			expect(await wearers(INSTANCE_NAMEPLATE_ID)).toEqual([here()]);

			await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
			await reset().expect(HTTP_STATUS.NO_CONTENT).execute();
			expect(await wearers(bannerId())).toEqual([]);
			expect(await wearers(INSTANCE_NAMEPLATE_ID)).toEqual([]);
			expect(await guildWearers()).toEqual([]);
		} finally {
			await two();
		}
	});

	test('leaving_removes_the_personal_index_rows', async () => {
		await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
		expect(await wearers(bannerId())).toEqual([here()]);
		expect(await guildWearers()).toEqual([`${world.wearer.userId}:${world.banner.id}`]);

		await leaveGuild(harness, world.wearer.token, world.guild.id);
		await drain();
		expect(await wearers(bannerId())).toEqual([]);
		expect(await guildWearers()).toEqual([]);
		const list = await createBuilder<PersonalNameplateListResponse>(harness, world.wearer.token)
			.get('/users/@me/nameplates')
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(list.nameplates.find((entry) => entry.id === world.banner.id)?.worn_in_count).toBe(0);
	});

	test('clearing_job_for_a_gone_member_removes_both_personal_rows', async () => {
		// Index rows left by a member who is no longer here (written before the leave clean-up covered them).
		const gone = await account();
		const guildId = createGuildID(BigInt(world.guild.id));
		const userId = createUserID(BigInt(gone.userId));
		await nameplates.addWearer(bannerId(), guildId, userId);
		await personal.addGuildWearer(guildId, userId, bannerId());
		const outcome = await getCosmeticsService().clearWornCosmetics(guildId, userId, {nameplateId: bannerId()});
		expect(outcome).toBe('not_member');
		expect(await wearers(bannerId())).toEqual([]);
		expect(await guildWearers()).toEqual([]);
	});

	test('refused_recheck_restores_the_index_rows', async () => {
		const two = await setLimitOverride(harness, {max_personal_nameplates: 2});
		try {
			const second = await upload(world.wearer, await still(BLUE));
			await wear({personal_nameplate_id: world.banner.id}).expect(HTTP_STATUS.OK).execute();
			// The second check, run once the index lists the new wear, refuses it (a block landed in between).
			const original = WearCheck.prototype.checkWear;
			let calls = 0;
			vi.spyOn(WearCheck.prototype, 'checkWear').mockImplementation(async function (this: WearCheck, ...args) {
				calls += 1;
				if (calls === 2) return {ok: false, error: 'NAMEPLATE_BLOCKED_IN_GUILD'};
				return original.apply(this, args);
			});
			await wear({personal_nameplate_id: second.id})
				.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
				.execute();
			expect((await stored())?.personalNameplateId).toBe(bannerId());
			expect(await wearers(BigInt(second.id))).toEqual([]);
			expect(await wearers(bannerId())).toEqual([here()]);
			expect(await guildWearers()).toEqual([`${world.wearer.userId}:${world.banner.id}`]);
		} finally {
			await two();
		}
	});

	test('my_guild_cosmetics_answers_both_slots_and_displayed', async () => {
		const empty = await myCosmetics().expect(HTTP_STATUS.OK).execute();
		expect(empty).toEqual({
			nameplate_id: null,
			personal_nameplate_id: null,
			name_font_id: null,
			personal_displayed: true,
			flag: null,
			flag_displayed: true,
			preset: null,
			preset_displayed: true,
			personal_presets: [],
		});
		await wearBoth();
		const mine = await myCosmetics().expect(HTTP_STATUS.OK).execute();
		const shape = MyGuildCosmeticsResponseSchema.parse(fixture('my_guild_cosmetics.json'));
		// The personal fixture predates flag and preset banners: its keys are all in the answer, and the flag and
		// preset banners fixtures (FlagBanners.test.ts, PresetBanners.test.ts) pin the five that came later.
		expect(
			Object.keys(mine)
				.filter((key) => !key.startsWith('flag') && !key.startsWith('preset') && key !== 'personal_presets')
				.sort(),
		).toEqual(Object.keys(shape).sort());
		expect(MyGuildCosmeticsResponseSchema.parse(mine)).toEqual({
			nameplate_id: INSTANCE_NAMEPLATE_ID.toString(),
			personal_nameplate_id: world.banner.id,
			name_font_id: null,
			personal_displayed: true,
			flag: null,
			flag_displayed: true,
			preset: null,
			preset_displayed: true,
			personal_presets: [],
		});

		await setFlags(world.guild, NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES);
		clearPersonalNameplateCacheForTesting();
		expect(await myCosmetics().expect(HTTP_STATUS.OK).execute()).toMatchObject({
			personal_nameplate_id: world.banner.id,
			personal_displayed: false,
		});
		await setFlags(world.guild, 0);

		// Blocked after it was worn (its clearing job not yet run): not displayed.
		await block(world.guild, [bannerId()]);
		worker.clear();
		expect(await myCosmetics().expect(HTTP_STATUS.OK).execute()).toMatchObject({
			personal_nameplate_id: world.banner.id,
			personal_displayed: false,
		});

		const outsider = await account();
		await myCosmetics(world.guild, outsider).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD).execute();
	});

	test('old_wear_check_refuses_personal_scope', async () => {
		// Today's path (`nameplate_id`) given a personal banner's id: nobody wears it as a community banner, not
		// even its owner. Old code reaches the same answer by asking for membership of guild PERSONAL_SCOPE.
		for (const member of [world.wearer, world.other]) {
			await wear({nameplate_id: world.banner.id}, member)
				.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
				.execute();
		}
		const isMember = await getGatewayService().hasGuildMember({
			guildId: createGuildID(PERSONAL_SCOPE),
			userId: createUserID(BigInt(world.wearer.userId)),
		});
		expect(isMember).toBe(false);
		const check = new WearCheck(
			nameplates,
			getCosmeticFontRepository(),
			getGatewayService(),
			getGuildRepository(),
			getUserRepository(),
		);
		expect(
			await check.checkWear(BigInt(world.wearer.userId), BigInt(world.guild.id), {nameplateId: bannerId()}),
		).toEqual({ok: false, error: 'UNKNOWN_NAMEPLATE'});
		expect(await wearers(bannerId())).toEqual([]);
	});

	test('logs_never_pair_user_and_personal_banner', () => {
		expect(logs.entries.length).toBeGreaterThan(0);
		expect(logs.pairing()).toEqual([]);
	});
});
