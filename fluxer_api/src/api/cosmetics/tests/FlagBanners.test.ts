// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Flag banners (charles/fluxer-native#1528), the server half: a member wears a country or region code, which clients
 * draw. The code rides on the existing wear routes, member payloads, the moderator reset, the admin clear field and
 * the community switch `nameplate_flags` bit 2 (`HIDE_FLAGS`).
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CLEAR_NAMEPLATE_WEARERS_TASK} from '@app/api/cosmetics/CosmeticsCleanup';
import {APPLY_COSMETICS_EVERYWHERE_TASK} from '@app/api/cosmetics/CosmeticsEverywhere';
import {flagBannersAvailable} from '@app/api/cosmetics/FlagBannerAvailability';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import {PERSONAL_JOBS_KEY} from '@app/api/cosmetics/PersonalRetirement';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildMemberRow} from '@app/api/database/types/GuildTypes';
import {createStaff, INTERNAL_NOTE} from '@app/api/enforcement/tests/EnforcementTestUtils';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {
	acceptInvite,
	addMemberRole,
	createChannelInvite,
	createGuild,
	createRole,
} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getAdminRepository} from '@app/api/middleware/ServiceSingletons';
import {GuildMember} from '@app/api/models/GuildMember';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {createTestWorkerHelpers, SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {INSTANCE_SCOPE, NAMEPLATE_FLAGS} from '@fluxer/constants/src/CosmeticsConstants';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {
	type CosmeticsEverywhereResponse,
	type MyGuildCosmeticsResponse,
	MyGuildCosmeticsResponse as MyGuildCosmeticsResponseSchema,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildAuditLogListResponse} from '@fluxer/schema/src/domains/guild/GuildAuditLogSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/flag_banners');
const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
/** The instance banner the fixtures wear (`member_with_flag.json`, `wear_response.json`). */
const INSTANCE_NAMEPLATE_ID = 1420000000000000501n;
const INSTANCE_HASH = '1f2e3d4c';
const HIDE_FLAGS = NAMEPLATE_FLAGS.HIDE_FLAGS;
const HIDE_PERSONAL = NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES;

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8')) as T;
}

interface World {
	owner: TestAccount;
	wearer: TestAccount;
	/** A member of `guild` whose role grants `MANAGE_NICKNAMES`. */
	moderator: TestAccount;
	guild: GuildResponse;
	targets: Array<GuildResponse>;
}

interface SessionData {
	disabled_gateway_features?: Array<string>;
	enabled_gateway_features?: Array<string>;
}

describe('Flag banners', () => {
	const logs = new PersonalLogAudit();
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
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
			{
				[APPLY_COSMETICS_EVERYWHERE_TASK]: applyCosmeticsEverywhere,
				[CLEAR_NAMEPLATE_WEARERS_TASK]: clearNameplateWearers,
			},
			{deferred: true},
		);
		setInjectedWorkerService(worker);
		world = await createWorld();
		await nameplates.create(instanceNameplate());
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	function instanceNameplate(): NameplateRow {
		return {
			guild_id: INSTANCE_SCOPE,
			nameplate_id: INSTANCE_NAMEPLATE_ID,
			name: 'Instance banner',
			hash: INSTANCE_HASH,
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

	async function createWorld(): Promise<World> {
		const owner = await account();
		const guild = await createGuild(harness, owner.token, 'Flag Club');
		const wearer = await account();
		const moderator = await account();
		for (const member of [wearer, moderator]) await join(guild, owner, member);
		const role = await createRole(harness, owner.token, guild.id, {
			name: 'Moderators',
			permissions: Permissions.MANAGE_NICKNAMES.toString(),
		});
		await addMemberRole(harness, owner.token, guild.id, moderator.userId, role.id);
		const targets: Array<GuildResponse> = [];
		for (let index = 1; index <= 2; index++) {
			const target = await createGuild(harness, owner.token, `Flag Target ${index}`);
			await join(target, owner, wearer);
			targets.push(target);
		}
		return {owner, wearer, moderator, guild, targets};
	}

	function wear(body: Record<string, unknown>, member = world.wearer, guild = world.guild) {
		return createBuilder<GuildMemberResponse>(harness, member.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body);
	}

	function everywhere(body: Record<string, unknown>, member = world.wearer) {
		return createBuilder<CosmeticsEverywhereResponse>(harness, member.token)
			.put('/users/@me/cosmetics/everywhere')
			.body(body);
	}

	function reset(body: Record<string, unknown> = {}, target = world.wearer) {
		return createBuilder(harness, world.moderator.token)
			.delete(`/guilds/${world.guild.id}/members/${target.userId}/cosmetics`)
			.body(body);
	}

	/** A PATCH of `nameplate_flags` that names both supported bits (`nameplate_flags_mask` 5). */
	function patchFlags(flags: number, guild = world.guild) {
		return patchGuild({nameplate_flags: flags, nameplate_flags_mask: HIDE_PERSONAL | HIDE_FLAGS}, guild);
	}

	function patchGuild(body: Record<string, unknown>, guild = world.guild) {
		return createBuilder<GuildResponse>(harness, world.owner.token).patch(`/guilds/${guild.id}`).body(body);
	}

	async function storedFlags(guild = world.guild): Promise<number | undefined> {
		return (await guilds.findUnique(createGuildID(BigInt(guild.id))))?.nameplateFlags;
	}

	async function setStoredFlags(flags: number, guild = world.guild): Promise<void> {
		const id = createGuildID(BigInt(guild.id));
		const current = await guilds.findUnique(id);
		await guilds.upsertPartial(id, {nameplate_flags: flags}, current!.toRow());
	}

	async function expectRefused(body: Record<string, unknown>, path: string) {
		const {response, json} = await patchGuild(body).executeRaw();
		const label = JSON.stringify(body);
		expect(response.status, label).toBe(HTTP_STATUS.BAD_REQUEST);
		const answer = json as unknown as {code: string; errors?: Array<{path: string}>};
		expect(answer.code, label).toBe(APIErrorCodes.INVALID_FORM_BODY);
		expect(
			answer.errors?.map((error) => error.path),
			label,
		).toContain(path);
	}

	function myCosmetics(guild = world.guild, member = world.wearer) {
		return createBuilder<MyGuildCosmeticsResponse>(harness, member.token)
			.get(`/guilds/${guild.id}/members/@me/cosmetics`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function stored(guild = world.guild, member = world.wearer) {
		return guilds.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	/** The member as a fresh read of the guild's member route builds it. */
	async function memberPayload(guild = world.guild, member = world.wearer): Promise<GuildMemberResponse> {
		clearMemberCosmeticsCacheForTesting();
		return createBuilder<GuildMemberResponse>(harness, world.owner.token)
			.get(`/guilds/${guild.id}/members/${member.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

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

	function clearJobs(kind: string) {
		return worker.recorded
			.filter((job) => job.taskType === CLEAR_NAMEPLATE_WEARERS_TASK)
			.map((job) => job.payload as Record<string, unknown>)
			.filter((payload) => payload.kind === kind);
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

	async function expectInvalidFlag(body: Record<string, unknown>, label: string) {
		const {response, json} = await wear(body).executeRaw();
		expect(response.status, label).toBe(HTTP_STATUS.BAD_REQUEST);
		const answer = json as unknown as {code: string; errors?: Array<{path: string}>};
		expect(answer.code, label).toBe(APIErrorCodes.INVALID_FORM_BODY);
		expect(
			answer.errors?.map((error) => error.path),
			label,
		).toContain('flag');
	}

	// The choice.

	test('set_keep_and_clear', async () => {
		const set = await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		expect(set.cosmetics).toEqual({nameplate: null, name_font: null, flag: 'CA'});
		expect((await stored())?.flagBanner).toBe('CA');
		// Absent keeps it, whatever else the save changes.
		const kept = await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		expect(kept.cosmetics?.flag).toBe('CA');
		expect((await stored())?.flagBanner).toBe('CA');
		// null clears it and leaves the banner.
		const cleared = await wear({flag: null}).expect(HTTP_STATUS.OK).execute();
		expect(cleared.cosmetics).toEqual({
			nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: INSTANCE_HASH},
			name_font: null,
		});
		expect('flag' in (cleared.cosmetics ?? {})).toBe(false);
		expect((await stored())?.flagBanner).toBeNull();
		// Nothing left at all: no cosmetics key.
		const bare = await wear({nameplate_id: null}).expect(HTTP_STATUS.OK).execute();
		expect('cosmetics' in bare).toBe(false);
	});

	test('subdivision_codes_are_accepted_and_sent_as_stored', async () => {
		for (const code of ['CA-QC', 'US-MD']) {
			const member = await wear({flag: code}).expect(HTTP_STATUS.OK).execute();
			expect(member.cosmetics?.flag).toBe(code);
			expect((await stored())?.flagBanner).toBe(code);
		}
		await wear({flag: 'CA-QC'}).expect(HTTP_STATUS.OK).execute();
		const payload = await memberPayload();
		expect(payload.cosmetics).toEqual(fixture<GuildMemberResponse>('member_with_subdivision_flag.json').cosmetics);
	});

	test('unknown_lower_case_and_malformed_codes_are_invalid_form_body', async () => {
		await wear({flag: 'FR'}).expect(HTTP_STATUS.OK).execute();
		for (const flag of [
			'ca',
			'Ca',
			'CAN',
			'ZZ',
			'XK',
			'UK',
			'CA-XX',
			'US-NY',
			'ca-qc',
			'CA_QC',
			'CAQC',
			'CA-QCQC',
			7,
		]) {
			await expectInvalidFlag({flag}, String(flag));
		}
		// A refused save writes nothing, the other fields included.
		await expectInvalidFlag({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), flag: 'ca'}, 'with a banner');
		expect((await stored())?.flagBanner).toBe('FR');
		expect((await stored())?.nameplateId).toBeNull();
		// As for every field, the request validator reads an empty string as null: it takes the flag off.
		await wear({flag: ''}).expect(HTTP_STATUS.OK).execute();
		expect((await stored())?.flagBanner).toBeNull();
		// The everywhere route uses the same schema.
		const {response} = await everywhere({flag: 'can'}).executeRaw();
		expect(response.status).toBe(HTTP_STATUS.BAD_REQUEST);
	});

	test('wear_request_and_response_match_fixtures', async () => {
		const member = await wear(fixture('wear_request.json')).expect(HTTP_STATUS.OK).execute();
		expect(member.cosmetics).toEqual(fixture<GuildMemberResponse>('wear_response.json').cosmetics);
		const payload = await memberPayload();
		expect(payload.cosmetics).toEqual(fixture<GuildMemberResponse>('member_with_flag.json').cosmetics);
	});

	test('nameplate_is_identical_with_and_without_a_flag', async () => {
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		const without = (await memberPayload()).cosmetics;
		await wear({flag: 'DE'}).expect(HTTP_STATUS.OK).execute();
		const withFlag = (await memberPayload()).cosmetics;
		expect(withFlag?.nameplate).toEqual(without?.nameplate);
		expect(withFlag?.name_font).toEqual(without?.name_font);
		expect(withFlag?.flag).toBe('DE');
		// Hidden, it is today's payload exactly.
		await patchFlags(HIDE_FLAGS).expect(HTTP_STATUS.OK).execute();
		expect((await memberPayload()).cosmetics).toEqual(without);
	});

	test('my_guild_cosmetics_answers_the_flag_and_whether_it_is_displayed', async () => {
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		const mine = await myCosmetics();
		// The flag fixture predates preset banners, which add their keys (PresetBanners.test.ts pins them).
		expect(MyGuildCosmeticsResponseSchema.parse(mine)).toEqual({
			...MyGuildCosmeticsResponseSchema.parse(fixture('my_guild_cosmetics.json')),
			preset: null,
			preset_displayed: true,
			personal_presets: [],
		});
		await patchFlags(HIDE_FLAGS).expect(HTTP_STATUS.OK).execute();
		expect(await myCosmetics()).toMatchObject({flag: 'CA', flag_displayed: false, personal_displayed: true});
	});

	test('old_rows_read_as_no_flag', async () => {
		const row = (await stored())!.toRow();
		const {flag_banner: _absent, ...oldRow} = row;
		expect(new GuildMember(oldRow as GuildMemberRow).flagBanner).toBeNull();
		expect(new GuildMember({...oldRow, flag_banner: null} as GuildMemberRow).flagBanner).toBeNull();
		expect((await stored())?.flagBanner).toBeNull();
		// A stored code no longer listed is never sent.
		await guilds.patchMemberIfPresent(row, {flag_banner: 'ZZ'});
		expect('cosmetics' in (await memberPayload())).toBe(false);
		expect((await myCosmetics()).flag).toBeNull();
	});

	// "Use in all communities".

	test('everywhere_applies_and_counts', async () => {
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const answer = await everywhere({flag: 'CA-QC'}).expect(202).execute();
		expect(answer).toEqual({guild_count: 3, skipped_count: 0, hidden_count: 0});
		await drain();
		for (const guild of [world.guild, ...world.targets]) {
			expect((await stored(guild))?.flagBanner, guild.name).toBe('CA-QC');
		}
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(3);
		for (const update of updates) expect(update.data.cosmetics?.flag).toBe('CA-QC');
		// A community hiding flags is written too, and counted like any other.
		await patchFlags(HIDE_FLAGS, world.targets[0]).expect(HTTP_STATUS.OK).execute();
		const off = await everywhere({flag: null}).expect(202).execute();
		expect(off).toEqual({guild_count: 3, skipped_count: 0, hidden_count: 0});
		await drain();
		for (const guild of [world.guild, ...world.targets]) expect((await stored(guild))?.flagBanner).toBeNull();
	});

	test('everywhere_job_carries_no_flag_code', async () => {
		worker.clear();
		await everywhere({flag: 'US-MD', nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(202).execute();
		const jobs = worker.byTask(APPLY_COSMETICS_EVERYWHERE_TASK);
		expect(jobs).toHaveLength(1);
		const payload = jobs[0]!.payload as Record<string, unknown>;
		expect(payload.flag).toBe(true);
		expect(JSON.stringify(payload)).not.toContain('US-MD');
		await drain();
		expect((await stored(world.targets[1]))?.flagBanner).toBe('US-MD');
		expect((await stored(world.targets[1]))?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
	});

	test('a_later_choice_supersedes_everywhere_for_the_flag', async () => {
		worker.clear();
		await everywhere({flag: 'CA'}).expect(202).execute();
		// Chosen again in one community before the job ran: the job leaves it there.
		await wear({flag: 'FR'}).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect((await stored())?.flagBanner).toBe('FR');
		expect((await stored(world.targets[0]))?.flagBanner).toBe('CA');
		// A later "everywhere" wins over an earlier one whose job runs late.
		worker.clear();
		await everywhere({flag: 'DE'}).expect(202).execute();
		const first = worker.pending.filter((job) => job.taskType === APPLY_COSMETICS_EVERYWHERE_TASK);
		worker.clear();
		await everywhere({flag: 'IT'}).expect(202).execute();
		await drain();
		for (const job of first) await applyCosmeticsEverywhere(job.payload, createTestWorkerHelpers());
		for (const guild of [world.guild, ...world.targets]) expect((await stored(guild))?.flagBanner).toBe('IT');
	});

	// The community switch.

	test('bit_2_hides_and_restores_with_a_walk', async () => {
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		// A member without a flag is not sent by the walk.
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}, world.moderator).expect(HTTP_STATUS.OK).execute();
		worker.clear();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const hidden = await patchFlags(HIDE_FLAGS).expect(HTTP_STATUS.OK).execute();
		expect(hidden.nameplate_flags).toBe(HIDE_FLAGS);
		expect(clearJobs('flag_display_changed')).toEqual([
			{kind: 'flag_display_changed', guildId: world.guild.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		// Bit 0 did not change: no personal walk.
		expect(clearJobs('personal_display_changed')).toEqual([]);
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([
			`flag_display:${world.guild.id}`,
		]);
		await drain();
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([]);
		const updates = memberUpdates(dispatchGuild);
		expect(updates.map((update) => update.data.user.id)).toEqual([world.wearer.userId]);
		expect(updates[0]!.data.cosmetics).toEqual({
			nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: INSTANCE_HASH},
			name_font: null,
		});
		// Saved, not shown: the choice stays.
		expect((await stored())?.flagBanner).toBe('CA');
		expect('flag' in ((await memberPayload()).cosmetics ?? {})).toBe(false);
		// A save while hidden is stored and answered without it.
		const saved = await wear({flag: 'FR'}).expect(HTTP_STATUS.OK).execute();
		expect('flag' in (saved.cosmetics ?? {})).toBe(false);
		expect((await stored())?.flagBanner).toBe('FR');

		dispatchGuild.mockClear();
		await patchFlags(0).expect(HTTP_STATUS.OK).execute();
		await drain();
		const restored = memberUpdates(dispatchGuild);
		expect(restored).toHaveLength(1);
		expect(restored[0]!.data.cosmetics?.flag).toBe('FR');
		expect((await memberPayload()).cosmetics?.flag).toBe('FR');
	});

	test('bit_0_and_bit_2_are_independent', async () => {
		worker.clear();
		await patchFlags(HIDE_PERSONAL).expect(HTTP_STATUS.OK).execute();
		expect(clearJobs('personal_display_changed')).toHaveLength(1);
		expect(clearJobs('flag_display_changed')).toEqual([]);
		await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		// Hiding personal banners does not hide flags.
		expect((await memberPayload()).cosmetics?.flag).toBe('CA');
		await drain();
		worker.clear();
		const both = await patchFlags(HIDE_PERSONAL | HIDE_FLAGS)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(both.nameplate_flags).toBe(5);
		expect(clearJobs('flag_display_changed')).toHaveLength(1);
		expect(clearJobs('personal_display_changed')).toEqual([]);
		await drain();
		worker.clear();
		const flagsOnly = await patchFlags(HIDE_FLAGS).expect(HTTP_STATUS.OK).execute();
		expect(flagsOnly.nameplate_flags).toBe(HIDE_FLAGS);
		expect(clearJobs('personal_display_changed')).toHaveLength(1);
		expect(clearJobs('flag_display_changed')).toEqual([]);
		expect('flag' in ((await memberPayload()).cosmetics ?? {})).toBe(false);
		await drain();
	});

	test('bits_1_and_3_up_are_refused_and_stored_bits_kept', async () => {
		for (const flags of [2, 8, 16, HIDE_FLAGS | 2, HIDE_FLAGS | 8]) {
			await patchFlags(flags).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		}
		expect((await guilds.findUnique(createGuildID(BigInt(world.guild.id))))?.nameplateFlags).toBe(0);
		// Bit 1 set by hand is kept by a PATCH of bit 2.
		const id = createGuildID(BigInt(world.guild.id));
		const current = await guilds.findUnique(id);
		await guilds.upsertPartial(id, {nameplate_flags: 2}, current!.toRow());
		expect((await patchFlags(HIDE_FLAGS).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(6);
		expect((await patchFlags(0).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(2);
		await drain();
	});

	// The write names the bits it means (`nameplate_flags_mask`). Released clients send only bit 0 and no mask.

	test('legacy_patch_without_mask_keeps_a_stored_bit_2', async () => {
		await setStoredFlags(HIDE_FLAGS);
		worker.clear();
		expect((await patchGuild({nameplate_flags: 1}).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(5);
		expect(await storedFlags()).toBe(5);
		expect(clearJobs('flag_display_changed')).toEqual([]);
		expect(clearJobs('personal_display_changed')).toHaveLength(1);
		expect((await patchGuild({nameplate_flags: 0}).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(4);
		expect(await storedFlags()).toBe(4);
		// And a clear bit 2 stays clear.
		await setStoredFlags(0);
		expect((await patchGuild({nameplate_flags: 1}).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(1);
		expect((await patchGuild({nameplate_flags: 0}).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(0);
		expect(clearJobs('flag_display_changed')).toEqual([]);
		await drain();
	});

	test('legacy_patch_with_bit_2_is_refused', async () => {
		for (const flags of [4, 5, 2, 8]) await expectRefused({nameplate_flags: flags}, 'nameplate_flags');
		expect(await storedFlags()).toBe(0);
	});

	test('mask_4_sets_and_clears_only_bit_2', async () => {
		await setStoredFlags(HIDE_PERSONAL);
		worker.clear();
		const set = await patchGuild({nameplate_flags: 4, nameplate_flags_mask: 4}).expect(HTTP_STATUS.OK).execute();
		expect(set.nameplate_flags).toBe(5);
		expect(clearJobs('flag_display_changed')).toHaveLength(1);
		expect(clearJobs('personal_display_changed')).toEqual([]);
		const cleared = await patchGuild({nameplate_flags: 0, nameplate_flags_mask: 4}).expect(HTTP_STATUS.OK).execute();
		expect(cleared.nameplate_flags).toBe(1);
		expect(clearJobs('flag_display_changed')).toHaveLength(2);
		expect(clearJobs('personal_display_changed')).toEqual([]);
		await drain();
	});

	test('mask_5_sets_both_and_queues_only_the_changed_bits_walk', async () => {
		worker.clear();
		const both = await patchGuild({nameplate_flags: 5, nameplate_flags_mask: 5}).expect(HTTP_STATUS.OK).execute();
		expect(both.nameplate_flags).toBe(5);
		expect(clearJobs('flag_display_changed')).toHaveLength(1);
		expect(clearJobs('personal_display_changed')).toHaveLength(1);
		await drain();
		worker.clear();
		// Only bit 0 changes: only its walk.
		const personalOff = await patchGuild({nameplate_flags: 4, nameplate_flags_mask: 5})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(personalOff.nameplate_flags).toBe(4);
		expect(clearJobs('personal_display_changed')).toHaveLength(1);
		expect(clearJobs('flag_display_changed')).toEqual([]);
		// The same value again: nothing queued.
		await patchGuild({nameplate_flags: 4, nameplate_flags_mask: 5}).expect(HTTP_STATUS.OK).execute();
		expect(clearJobs('personal_display_changed')).toHaveLength(1);
		await drain();
	});

	test('mask_with_bits_outside_it_or_alone_or_unsupported_is_refused', async () => {
		await setStoredFlags(2);
		for (const body of [
			{nameplate_flags: 5, nameplate_flags_mask: 4},
			{nameplate_flags: 1, nameplate_flags_mask: 4},
			{nameplate_flags: 4, nameplate_flags_mask: 1},
			{nameplate_flags: 2, nameplate_flags_mask: 5},
		]) {
			await expectRefused(body, 'nameplate_flags');
		}
		for (const mask of [4, 1, 5]) await expectRefused({nameplate_flags_mask: mask}, 'nameplate_flags_mask');
		// 8 (HIDE_OTHER_TAGS, community tags) and its combinations are valid masks since charles/fluxer-native#1530, and
		// 2 and 16 (other communities' banners) since charles/fluxer-native#1541: every mask from 1 to 31.
		for (const mask of [0, 32, 33, 64, -1]) {
			await expectRefused({nameplate_flags: 0, nameplate_flags_mask: mask}, 'nameplate_flags_mask');
		}
		expect(await storedFlags()).toBe(2);
		expect(clearJobs('flag_display_changed')).toEqual([]);
		expect(clearJobs('personal_display_changed')).toEqual([]);
	});

	test('patch_requests_match_fixtures', async () => {
		await setStoredFlags(HIDE_PERSONAL);
		const request = fixture<Record<string, unknown>>('patch_hide_flags_request.json');
		expect(request).toEqual({nameplate_flags: 4, nameplate_flags_mask: 4});
		expect((await patchGuild(request).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(5);
		const both = fixture<Record<string, unknown>>('patch_both_request.json');
		expect((await patchGuild(both).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(both.nameplate_flags);
		const legacy = fixture<Record<string, unknown>>('patch_legacy_request.json');
		expect(legacy).toEqual({nameplate_flags: 0});
		await setStoredFlags(HIDE_PERSONAL | HIDE_FLAGS);
		expect((await patchGuild(legacy).expect(HTTP_STATUS.OK).execute()).nameplate_flags).toBe(HIDE_FLAGS);
		await drain();
	});

	test('flips_share_the_communitys_budget', async () => {
		// NAMEPLATE_FLAG_FLIPS: 4 per 10 minutes, bit 0 and bit 2 together.
		for (const flags of [HIDE_FLAGS, 0, HIDE_PERSONAL, HIDE_PERSONAL | HIDE_FLAGS]) {
			await patchFlags(flags).expect(HTTP_STATUS.OK).execute();
		}
		await patchFlags(0).expect(429).execute();
		await drain();
	});

	// Limits and the trait.

	test('limit_off_refuses_flag_and_hides_it', async () => {
		await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		const restore = await setLimitOverride(harness, {feature_flag_banners: 0});
		try {
			await wear({flag: 'FR'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
			await everywhere({flag: 'FR'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
			// Refused whole: the banner in the same save is not written either.
			await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), flag: 'FR'})
				.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
				.execute();
			expect((await stored())?.nameplateId).toBeNull();
			// Worn, but not shown.
			expect((await stored())?.flagBanner).toBe('CA');
			expect('cosmetics' in (await memberPayload())).toBe(false);
			expect((await myCosmetics()).flag_displayed).toBe(false);
			// Other cosmetics still work, and taking the flag off is always allowed.
			const banner = await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
			expect(banner.cosmetics).toEqual({
				nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: INSTANCE_HASH},
				name_font: null,
			});
			await wear({flag: null}).expect(HTTP_STATUS.OK).execute();
			expect((await stored())?.flagBanner).toBeNull();
		} finally {
			await restore();
		}
	});

	test('member_cosmetics_off_refuses_and_hides_flags_too', async () => {
		await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		expect((await myCosmetics()).flag_displayed).toBe(true);
		const restore = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		try {
			await wear({flag: 'FR'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
			expect('cosmetics' in (await memberPayload())).toBe(false);
			// Never "displayed" while payloads carry no cosmetics at all.
			expect(await myCosmetics()).toMatchObject({flag: 'CA', flag_displayed: false});
		} finally {
			await restore();
		}
	});

	test('trait_refuses_new_flags_but_does_not_hide_one_worn', async () => {
		await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		await setTraits(world.wearer, [UserTraits.NO_FLAG_BANNERS]);
		await wear({flag: 'FR'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		await everywhere({flag: 'FR'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		// The worn flag stays shown: the admin clear takes it off.
		expect((await memberPayload()).cosmetics?.flag).toBe('CA');
		// The trait stops flags only, and taking it off is allowed.
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		await wear({flag: null}).expect(HTTP_STATUS.OK).execute();
		expect((await stored())?.flagBanner).toBeNull();
	});

	test('flag_saves_share_the_save_rate_limit', async () => {
		const restore = await setLimitOverride(harness, {member_cosmetics_saves_per_minute: 2});
		try {
			await wear({flag: 'CA'}).header(ENABLE_RATE_LIMITS, 'true').expect(HTTP_STATUS.OK).execute();
			await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
				.header(ENABLE_RATE_LIMITS, 'true')
				.expect(HTTP_STATUS.OK)
				.execute();
			await wear({flag: 'FR'}).header(ENABLE_RATE_LIMITS, 'true').expect(429).execute();
			expect((await stored())?.flagBanner).toBe('CA');
		} finally {
			await restore();
		}
		const everywhereLimit = await setLimitOverride(harness, {member_cosmetics_everywhere_per_minute: 1});
		try {
			await everywhere({flag: 'CA'}).header(ENABLE_RATE_LIMITS, 'true').expect(202).execute();
			await everywhere({nameplate_id: null}).header(ENABLE_RATE_LIMITS, 'true').expect(429).execute();
		} finally {
			await everywhereLimit();
		}
		await drain();
	});

	// Moderation.

	test('moderator_reset_flag_clears_only_the_flag', async () => {
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await reset({flag: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect((await stored())?.flagBanner).toBeNull();
		expect((await stored())?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(1);
		expect('flag' in (updates[0]!.data.cosmetics ?? {})).toBe(false);
		const log = await createBuilder<GuildAuditLogListResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${AuditLogActionType.MEMBER_UPDATE}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		const entries = log.audit_log_entries.filter((entry) => entry.target_id === world.wearer.userId);
		expect(entries).toHaveLength(1);
		expect(entries[0]!.changes?.find((change) => change.key === 'flag')).toMatchObject({old_value: 'CA'});
		// The empty body takes the flag off too; `nameplate` alone does not.
		await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		await reset({nameplate: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect((await stored())?.flagBanner).toBe('CA');
		await reset().expect(HTTP_STATUS.NO_CONTENT).execute();
		expect((await stored())?.flagBanner).toBeNull();
	});

	test('admin_clear_takes_the_flag_off_everywhere_and_is_audited', async () => {
		await everywhere({flag: 'CA'}).expect(202).execute();
		await drain();
		const staff = await createStaff(harness);
		const before = new Set((await getAdminRepository().listAllAuditLogsPaginated(100000)).map((log) => log.logId));
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await createBuilder(harness, staff.token)
			.delete(`/admin/users/${world.wearer.userId}/profile-fields`)
			.header('X-Audit-Log-Reason', INTERNAL_NOTE)
			.body({fields: ['flag_banner'], basis: {type: 'housekeeping'}})
			.expect(HTTP_STATUS.OK)
			.execute();
		for (const guild of [world.guild, ...world.targets]) expect((await stored(guild))?.flagBanner).toBeNull();
		expect(memberUpdates(dispatchGuild)).toHaveLength(3);
		const logs = (await getAdminRepository().listAllAuditLogsPaginated(100000)).filter((log) => !before.has(log.logId));
		expect(logs.map((log) => ({action: log.action, metadata: Object.fromEntries(log.metadata)}))).toEqual([
			{action: 'clear_fields', metadata: expect.objectContaining({fields: 'flag_banner', basis: 'housekeeping'})},
		]);
		// Nothing left: a second clear is a no-op.
		await createBuilder(harness, staff.token)
			.delete(`/admin/users/${world.wearer.userId}/profile-fields`)
			.header('X-Audit-Log-Reason', INTERNAL_NOTE)
			.body({fields: ['flag_banner'], basis: {type: 'housekeeping'}})
			.expect(HTTP_STATUS.OK)
			.execute();
	});

	test('logs_never_pair_a_user_with_a_flag_code', () => {
		expect(logs.entries.length).toBeGreaterThan(0);
		const flagKeys = new Set(['flag', 'flag_banner', 'flagBanner', 'flagValue']);
		const codes = ['"CA"', '"FR"', '"DE"', '"IT"', '"CA-QC"', '"US-MD"', 'CA-QC', 'US-MD'];
		const pairing = logs.entries.filter((entry) => {
			const text = `${entry.message ?? ''} ${JSON.stringify(entry.fields, (_key, value: unknown) => {
				if (typeof value === 'bigint') return value.toString();
				if (value instanceof Error) return value.message;
				return value;
			})}`;
			const namesUser = /user_?id|userId|ownerId|wearerId/i.test(text);
			const namesFlag =
				[...flagKeys].some((key) => text.includes(`"${key}":"`)) || codes.some((code) => text.includes(code));
			return namesUser && namesFlag;
		});
		expect(pairing).toEqual([]);
	});
});

describe('Flag banners: capability', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	async function sessionReady(): Promise<SessionData> {
		const account = await createTestAccount(harness);
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		return response.data;
	}

	async function features(): Promise<Record<string, unknown>> {
		const answer = await createBuilderWithoutAuth<{features: Record<string, unknown>}>(harness)
			.get('/.well-known/fluxer')
			.execute();
		return answer.features;
	}

	/** Runs `body` with `values` in every rule and in one rule matching everyone ("off for everyone"). */
	async function withLimitsEverywhere(values: Record<string, number>, body: () => Promise<void>) {
		const admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (rules: LimitConfigSnapshot['rules']) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions: current.limit_config.traitDefinitions, rules}})
				.expect(200)
				.execute();
		};
		const everyRule = current.limit_config.rules.map((rule) => ({...rule, limits: {...rule.limits, ...values}}));
		await write([...everyRule, {id: 'flag_everyone', limits: values}]);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules);
		}
	}

	test('discovery_and_session_data_advertise_flag_banners', async () => {
		const shown = await features();
		const expected = fixture<Record<string, boolean>>('discovery_features.json');
		for (const [key, value] of Object.entries(expected)) expect(shown[key], key).toBe(value);
		const session = await sessionReady();
		expect(session.enabled_gateway_features).toContain('flag_banners');
		expect(session.disabled_gateway_features).toBeUndefined();
	});

	test('zero_everywhere_turns_the_capability_off', async () => {
		await withLimitsEverywhere({feature_flag_banners: 0}, async () => {
			expect((await features()).flag_banners).toBe(false);
			expect((await features()).member_cosmetics).toBe(true);
			const session = await sessionReady();
			expect(session.disabled_gateway_features).toEqual(['flag_banners']);
			// Still opted in: the gateway drops it because it is disabled.
			expect(session.enabled_gateway_features).toContain('flag_banners');
		});
		await withLimitsEverywhere({feature_member_cosmetics: 0}, async () => {
			expect((await features()).flag_banners).toBe(false);
			expect((await sessionReady()).disabled_gateway_features).toContain('flag_banners');
		});
		expect((await features()).flag_banners).toBe(true);
	});

	test('availability_follows_the_rules', () => {
		const snapshot = (rules: LimitConfigSnapshot['rules']): LimitConfigSnapshot => ({
			traitDefinitions: ['premium'],
			rules,
		});
		expect(flagBannersAvailable(null)).toBe(true);
		expect(flagBannersAvailable(snapshot([]))).toBe(true);
		expect(flagBannersAvailable(snapshot([{id: 'off', limits: {feature_flag_banners: 0}}]))).toBe(false);
		expect(
			flagBannersAvailable(
				snapshot([
					{id: 'off', limits: {feature_flag_banners: 0}},
					{id: 'premium', filters: {traits: ['premium']}, limits: {feature_flag_banners: 1}},
				]),
			),
		).toBe(true);
		expect(flagBannersAvailable(snapshot([{id: 'off', limits: {feature_member_cosmetics: 0}}]))).toBe(false);
	});
});
