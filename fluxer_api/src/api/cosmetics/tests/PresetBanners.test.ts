// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Preset name banners, the server half (task 2): a member wears one of `PRESET_BANNER_CODES`, which clients draw from
 * a recipe they ship. The code rides on the wear route, member payloads, "get my guild cosmetics" and the moderator
 * reset (`nameplate: true` and the empty body take it off). A member row keeps at most one of a flag and a preset.
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {APPLY_COSMETICS_EVERYWHERE_TASK} from '@app/api/cosmetics/CosmeticsEverywhere';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildMemberRow} from '@app/api/database/types/GuildTypes';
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
import {GuildMember} from '@app/api/models/GuildMember';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {INSTANCE_SCOPE, PRESET_BANNER_CODES} from '@fluxer/constants/src/CosmeticsConstants';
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

const FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/preset_banners');
const FLAG_FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/flag_banners');
/** The instance banner the fixtures wear (`wear_request.json`, `wear_response.json`). */
const INSTANCE_NAMEPLATE_ID = 1420000000000000501n;
const INSTANCE_HASH = '1f2e3d4c';
/**
 * A trait whose rule turns presets back on. A trait rule can only raise a limit, so "off for one user" is a rule
 * turning the feature off for everyone and this trait's rule turning it on again for everyone else.
 */
const PRESETS_ON_TRAIT = 'test_presets_on';

function fixture<T>(name: string, dir = FIXTURES): T {
	return JSON.parse(readFileSync(resolve(dir, name), 'utf8')) as T;
}

interface World {
	owner: TestAccount;
	wearer: TestAccount;
	/** A member of `guild` whose role grants `MANAGE_NICKNAMES`. */
	moderator: TestAccount;
	guild: GuildResponse;
}

interface SessionData {
	disabled_gateway_features?: Array<string>;
	enabled_gateway_features?: Array<string>;
}

interface InvalidBody {
	code: string;
	errors?: Array<{path: string}>;
}

describe('Preset banners', () => {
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
		worker = new SyncTaskWorkerService({[APPLY_COSMETICS_EVERYWHERE_TASK]: applyCosmeticsEverywhere}, {deferred: true});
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
		const guild = await createGuild(harness, owner.token, 'Preset Club');
		const wearer = await account();
		const moderator = await account();
		for (const member of [wearer, moderator]) await join(guild, owner, member);
		const role = await createRole(harness, owner.token, guild.id, {
			name: 'Moderators',
			permissions: Permissions.MANAGE_NICKNAMES.toString(),
		});
		await addMemberRole(harness, owner.token, guild.id, moderator.userId, role.id);
		return {owner, wearer, moderator, guild};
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

	function myCosmetics(guild = world.guild, member = world.wearer) {
		return createBuilder<MyGuildCosmeticsResponse>(harness, member.token)
			.get(`/guilds/${guild.id}/members/@me/cosmetics`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function stored(guild = world.guild, member = world.wearer) {
		return guilds.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	/** The member as another user's fresh read of the guild's member route builds it. */
	async function memberPayload(member = world.wearer, viewer = world.owner): Promise<GuildMemberResponse> {
		clearMemberCosmeticsCacheForTesting();
		return createBuilder<GuildMemberResponse>(harness, viewer.token)
			.get(`/guilds/${world.guild.id}/members/${member.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE')
			.map((params) => ({guildId: params.guildId.toString(), data: params.data as GuildMemberResponse}));
	}

	async function expectInvalidPreset(
		request: {executeRaw(): Promise<{response: Response; json: unknown}>},
		label: string,
	) {
		const {response, json} = await request.executeRaw();
		expect(response.status, label).toBe(HTTP_STATUS.BAD_REQUEST);
		const answer = json as InvalidBody;
		expect(answer.code, label).toBe(APIErrorCodes.INVALID_FORM_BODY);
		expect(
			answer.errors?.map((error) => error.path),
			label,
		).toContain('preset');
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

	/** What the wearer's row holds of the two drawn banners. */
	async function drawn(): Promise<{flag: string | null; preset: string | null}> {
		const member = await stored();
		return {flag: member?.flagBanner ?? null, preset: member?.presetBanner ?? null};
	}

	// Wearing.

	test('wearing_a_preset_shows_it_to_others', async () => {
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		const before = (await memberPayload()).cosmetics;
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const answer = await wear({preset: 'ocean'}).expect(HTTP_STATUS.OK).execute();
		expect(answer.cosmetics?.preset).toBe('ocean');
		// The banner is what it was: a preset never changes `nameplate`.
		expect(answer.cosmetics?.nameplate).toEqual(before?.nameplate);
		expect(answer.cosmetics?.nameplate).toEqual({id: INSTANCE_NAMEPLATE_ID.toString(), asset: INSTANCE_HASH});
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(1);
		expect(updates[0]!.guildId).toBe(world.guild.id);
		expect(updates[0]!.data.cosmetics).toEqual(answer.cosmetics);
		// Another member's read carries it too.
		expect((await memberPayload(world.wearer, world.moderator)).cosmetics).toEqual(answer.cosmetics);
		expect((await stored())?.presetBanner).toBe('ocean');
	});

	test('every_listed_code_is_accepted', async () => {
		for (const code of PRESET_BANNER_CODES) {
			const member = await wear({preset: code}).expect(HTTP_STATUS.OK).execute();
			expect(member.cosmetics?.preset, code).toBe(code);
		}
	});

	test('null_clears_and_absent_keeps', async () => {
		await wear({preset: 'ember'}).expect(HTTP_STATUS.OK).execute();
		// Absent keeps it, whatever else the save changes.
		const kept = await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		expect(kept.cosmetics?.preset).toBe('ember');
		expect((await stored())?.presetBanner).toBe('ember');
		// null clears it and leaves the banner.
		const cleared = await wear({preset: null}).expect(HTTP_STATUS.OK).execute();
		expect(cleared.cosmetics).toEqual({
			nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: INSTANCE_HASH},
			name_font: null,
		});
		expect('preset' in (cleared.cosmetics ?? {})).toBe(false);
		expect((await stored())?.presetBanner).toBeNull();
		// Nothing left at all: no cosmetics key.
		const bare = await wear({nameplate_id: null}).expect(HTTP_STATUS.OK).execute();
		expect('cosmetics' in bare).toBe(false);
	});

	test('an_unlisted_code_is_refused_on_preset', async () => {
		await wear({preset: 'gold'}).expect(HTTP_STATUS.OK).execute();
		for (const preset of ['OCEAN', 'Ocean', 'nope', 'x', 'ocean ', 'a_very_long_code_name', 'CA', 1, true]) {
			await expectInvalidPreset(wear({preset}), JSON.stringify(preset));
		}
		// Refused whole: the banner in the same save is not written either, and the worn preset stays.
		await expectInvalidPreset(wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), preset: 'nope'}), 'with a banner');
		expect((await stored())?.nameplateId).toBeNull();
		expect((await stored())?.presetBanner).toBe('gold');
		// As for every field, the request validator reads an empty string as null: it takes the preset off.
		await wear({preset: ''}).expect(HTTP_STATUS.OK).execute();
		expect((await stored())?.presetBanner).toBeNull();
	});

	// One of flag and preset (spec 4.3).

	test('one_of_flag_and_preset', async () => {
		const starts = {
			flag: async () => {
				await wear({flag: 'CA', preset: null}).expect(HTTP_STATUS.OK).execute();
				expect(await drawn()).toEqual({flag: 'CA', preset: null});
			},
			preset: async () => {
				await wear({preset: 'ocean', flag: null}).expect(HTTP_STATUS.OK).execute();
				expect(await drawn()).toEqual({flag: null, preset: 'ocean'});
			},
		};
		type Start = keyof typeof starts;
		const rows: Array<{
			body: Record<string, unknown>;
			expected: (start: Start) => {flag: string | null; preset: string | null} | 'refused';
		}> = [
			// A preset code, with no flag key or flag null: preset set, flag cleared.
			{body: {preset: 'dusk'}, expected: () => ({flag: null, preset: 'dusk'})},
			{body: {preset: 'dusk', flag: null}, expected: () => ({flag: null, preset: 'dusk'})},
			// A flag code, with no preset key or preset null: flag set, preset cleared.
			{body: {flag: 'FR'}, expected: () => ({flag: 'FR', preset: null})},
			{body: {flag: 'FR', preset: null}, expected: () => ({flag: 'FR', preset: null})},
			// Both with a code: refused on preset, nothing written.
			{body: {flag: 'FR', preset: 'dusk'}, expected: () => 'refused'},
			// One null alone: that one cleared, the other kept.
			{
				body: {preset: null},
				expected: (start) => (start === 'flag' ? {flag: 'CA', preset: null} : {flag: null, preset: null}),
			},
			{
				body: {flag: null},
				expected: (start) => (start === 'flag' ? {flag: null, preset: null} : {flag: null, preset: 'ocean'}),
			},
		];
		for (const start of Object.keys(starts) as Array<Start>) {
			for (const row of rows) {
				const label = `${start} then ${JSON.stringify(row.body)}`;
				await starts[start]();
				const before = await drawn();
				const expected = row.expected(start);
				if (expected === 'refused') {
					await expectInvalidPreset(wear(row.body), label);
					expect(await drawn(), label).toEqual(before);
					continue;
				}
				const answer = await wear(row.body).expect(HTTP_STATUS.OK).execute();
				expect(await drawn(), label).toEqual(expected);
				expect(answer.cosmetics?.flag ?? null, label).toBe(expected.flag);
				expect(answer.cosmetics?.preset ?? null, label).toBe(expected.preset);
			}
		}
	});

	test('both_codes_are_refused_before_the_save_is_counted', async () => {
		const restore = await setLimitOverride(harness, {member_cosmetics_saves_per_minute: 1});
		try {
			await expectInvalidPreset(
				wear({flag: 'FR', preset: 'dusk'}).header('x-fluxer-test-enable-rate-limits', 'true'),
				'both',
			);
			// The refused request took nothing from the save budget.
			await wear({preset: 'dusk'}).header('x-fluxer-test-enable-rate-limits', 'true').expect(HTTP_STATUS.OK).execute();
		} finally {
			await restore();
		}
		// "Use in all communities" refuses both codes the same way, and queues nothing.
		await expectInvalidPreset(everywhere({flag: 'FR', preset: 'dusk'}), 'everywhere');
		expect(worker.recorded.filter((job) => job.taskType === APPLY_COSMETICS_EVERYWHERE_TASK)).toEqual([]);
	});

	test('a_flag_save_changes_nothing_else_when_no_preset_is_worn', async () => {
		const before = (await stored())!.toRow();
		expect(before.preset_banner).toBeNull();
		const flagRequest = fixture<Record<string, unknown>>('wear_request.json', FLAG_FIXTURES);
		const answer = await wear(flagRequest).expect(HTTP_STATUS.OK).execute();
		// Exactly the flag banners answer: no preset key anywhere.
		expect(answer.cosmetics).toEqual(fixture<GuildMemberResponse>('wear_response.json', FLAG_FIXTURES).cosmetics);
		expect('preset' in (answer.cosmetics ?? {})).toBe(false);
		expect((await memberPayload()).cosmetics).toEqual(
			fixture<GuildMemberResponse>('member_with_flag.json', FLAG_FIXTURES).cosmetics,
		);
		// The stored row is what a flag save wrote before presets, with preset_banner null beside it.
		const after = (await stored())!.toRow();
		const {flag_banner, nameplate_id, nameplate_hash, nameplate_source_guild_id, version, ...rest} = after;
		const {
			flag_banner: _flag,
			nameplate_id: _id,
			nameplate_hash: _hash,
			nameplate_source_guild_id: _source,
			version: _version,
			...restBefore
		} = before;
		expect(rest).toEqual(restBefore);
		expect({flag_banner, nameplate_id, nameplate_hash, nameplate_source_guild_id}).toEqual({
			flag_banner: flagRequest.flag,
			nameplate_id: INSTANCE_NAMEPLATE_ID,
			nameplate_hash: INSTANCE_HASH,
			nameplate_source_guild_id: INSTANCE_SCOPE,
		});
		expect(version).toBeGreaterThan(before.version);
		expect(after.preset_banner).toBeNull();
	});

	// Payloads.

	test('a_member_without_a_preset_is_serialised_as_before', async () => {
		// Nothing worn: no cosmetics key at all.
		expect('cosmetics' in (await memberPayload())).toBe(false);
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		const payload = await memberPayload();
		expect(payload.cosmetics).toEqual({
			nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: INSTANCE_HASH},
			name_font: null,
		});
		expect(Object.keys(payload.cosmetics!)).toEqual(['nameplate', 'name_font']);
	});

	test('a_member_wearing_only_a_preset', async () => {
		const answer = await wear({preset: 'ocean'}).expect(HTTP_STATUS.OK).execute();
		expect(answer.cosmetics).toEqual({nameplate: null, name_font: null, preset: 'ocean'});
		expect((await memberPayload()).cosmetics).toEqual(
			fixture<GuildMemberResponse>('member_with_preset.json').cosmetics,
		);
	});

	test('wear_request_and_response_match_fixtures', async () => {
		const member = await wear(fixture('wear_request.json')).expect(HTTP_STATUS.OK).execute();
		expect(member.cosmetics).toEqual(fixture<GuildMemberResponse>('wear_response.json').cosmetics);
		expect((await memberPayload()).cosmetics).toEqual(fixture<GuildMemberResponse>('wear_response.json').cosmetics);
	});

	test('my_guild_cosmetics_reports_preset_and_preset_displayed', async () => {
		expect(await myCosmetics()).toMatchObject({preset: null, preset_displayed: true, flag: null});
		await wear(fixture('wear_request.json')).expect(HTTP_STATUS.OK).execute();
		const mine = await myCosmetics();
		expect(Object.keys(mine)).toEqual(Object.keys(fixture('my_guild_cosmetics.json')));
		expect(MyGuildCosmeticsResponseSchema.parse(mine)).toEqual(
			MyGuildCosmeticsResponseSchema.parse(fixture('my_guild_cosmetics.json')),
		);
		// A flag save takes the preset off, and the answer says so.
		await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		expect(await myCosmetics()).toMatchObject({flag: 'CA', preset: null, preset_displayed: true});
	});

	test('a_stored_code_no_longer_listed_is_not_sent', async () => {
		const row = (await stored())!.toRow();
		await guilds.patchMemberIfPresent(row, {preset_banner: 'retired'});
		expect((await stored())?.presetBanner).toBe('retired');
		expect('cosmetics' in (await memberPayload())).toBe(false);
		expect((await myCosmetics()).preset).toBeNull();
		// Old rows (no column) read as no preset.
		const {preset_banner: _absent, ...oldRow} = row;
		expect(new GuildMember(oldRow as GuildMemberRow).presetBanner).toBeNull();
		// A new save replaces it as usual.
		await wear({preset: 'pearl'}).expect(HTTP_STATUS.OK).execute();
		expect((await memberPayload()).cosmetics?.preset).toBe('pearl');
	});

	test('a_row_with_both_a_flag_and_a_preset_sends_the_flag_only', async () => {
		// An old API pod's flag save, during a mixed-version rollout, leaves a stored preset next to the flag.
		await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		await guilds.patchMemberIfPresent((await stored())!.toRow(), {preset_banner: 'ocean'});
		expect((await stored())?.flagBanner).toBe('CA');
		expect((await stored())?.presetBanner).toBe('ocean');
		const cosmetics = (await memberPayload()).cosmetics!;
		expect(cosmetics.flag).toBe('CA');
		expect('preset' in cosmetics).toBe(false);
		// The stored preset stays until the member next saves.
		expect((await stored())?.presetBanner).toBe('ocean');
	});

	// The off switches.

	test('the_limit_at_zero_refuses_hides_and_unadvertises', async () => {
		await wear({preset: 'ocean'}).expect(HTTP_STATUS.OK).execute();
		await wear({preset: 'sunset'}, world.moderator).expect(HTTP_STATUS.OK).execute();
		// Off for one user: off for everyone, then on again for everyone but the wearer (`PRESETS_ON_TRAIT`).
		await withRules(
			[
				{id: 'presets_off', limits: {feature_preset_banners: 0}},
				{id: 'presets_on', filters: {traits: [PRESETS_ON_TRAIT]}, limits: {feature_preset_banners: 1}},
			],
			[PRESETS_ON_TRAIT],
			async () => {
				for (const member of [world.owner, world.moderator]) await setTraits(member, [PRESETS_ON_TRAIT]);
				// Still advertised: it works for someone.
				expect((await features()).preset_banners).toBe(true);
				await wear({preset: 'gold'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
				// Refused whole: the banner in the same save is not written either.
				await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), preset: 'gold'})
					.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
					.execute();
				expect((await stored())?.nameplateId).toBeNull();
				// Kept, but carried in no one's payload of them.
				expect((await stored())?.presetBanner).toBe('ocean');
				expect('cosmetics' in (await memberPayload())).toBe(false);
				expect('cosmetics' in (await memberPayload(world.wearer, world.moderator))).toBe(false);
				expect(await myCosmetics()).toMatchObject({preset: 'ocean', preset_displayed: false});
				// Others are untouched.
				expect((await memberPayload(world.moderator)).cosmetics?.preset).toBe('sunset');
				// Clearing is always allowed, and so are the other cosmetics and flags.
				const banner = await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
				expect('preset' in (banner.cosmetics ?? {})).toBe(false);
				await wear({preset: null}).expect(HTTP_STATUS.OK).execute();
				expect((await stored())?.presetBanner).toBeNull();
				await wear({flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
			},
		);
		// Off for everyone: refused, hidden, and the capability is not advertised.
		await wear({preset: 'ocean', flag: null}).expect(HTTP_STATUS.OK).execute();
		await withLimitsEverywhere({feature_preset_banners: 0}, async () => {
			await wear({preset: 'gold'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
			await wear({preset: 'gold'}, world.moderator)
				.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
				.execute();
			// The wearer still shows the banner worn earlier, without the preset; the moderator wore only a preset.
			expect((await memberPayload()).cosmetics).toEqual({
				nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: INSTANCE_HASH},
				name_font: null,
			});
			expect('cosmetics' in (await memberPayload(world.moderator))).toBe(false);
			expect((await myCosmetics()).preset_displayed).toBe(false);
			expect((await features()).preset_banners).toBe(false);
			expect((await sessionReady()).disabled_gateway_features).toContain('preset_banners');
		});
		// Turned back on, the stored choices show again.
		expect((await memberPayload()).cosmetics?.preset).toBe('ocean');
		expect((await features()).preset_banners).toBe(true);
	});

	test('member_cosmetics_off_hides_presets', async () => {
		await wear({preset: 'ocean'}).expect(HTTP_STATUS.OK).execute();
		expect((await myCosmetics()).preset_displayed).toBe(true);
		const restore = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		try {
			await wear({preset: 'gold'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
			expect('cosmetics' in (await memberPayload())).toBe(false);
			expect(await myCosmetics()).toMatchObject({preset: 'ocean', preset_displayed: false});
		} finally {
			await restore();
		}
	});

	// Moderation.

	test('reset_with_nameplate_true_and_with_an_empty_body_clears_the_preset', async () => {
		await wear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), preset: 'ocean'}).expect(HTTP_STATUS.OK).execute();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await reset({nameplate: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect(await drawn()).toEqual({flag: null, preset: null});
		expect((await stored())?.nameplateId).toBeNull();
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(1);
		expect('cosmetics' in updates[0]!.data).toBe(false);
		const log = await createBuilder<GuildAuditLogListResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${AuditLogActionType.MEMBER_UPDATE}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		const entries = log.audit_log_entries.filter((entry) => entry.target_id === world.wearer.userId);
		expect(entries).toHaveLength(1);
		expect(entries[0]!.changes?.find((change) => change.key === 'preset')).toMatchObject({old_value: 'ocean'});
		// The empty body takes it off too.
		await wear({preset: 'ember'}).expect(HTTP_STATUS.OK).execute();
		await reset().expect(HTTP_STATUS.NO_CONTENT).execute();
		expect((await stored())?.presetBanner).toBeNull();
	});

	test('reset_with_name_font_alone_keeps_it', async () => {
		await wear({preset: 'ocean'}).expect(HTTP_STATUS.OK).execute();
		for (const body of [{name_font: true}, {personal_nameplate: true}, {flag: true}]) {
			await reset(body).expect(HTTP_STATUS.NO_CONTENT).execute();
			expect((await stored())?.presetBanner, JSON.stringify(body)).toBe('ocean');
		}
	});

	test('no_log_line_pairs_a_user_with_a_code', () => {
		expect(logs.entries.length).toBeGreaterThan(0);
		const presetKeys = ['preset', 'preset_banner', 'presetBanner'];
		const pairing = logs.entries.filter((entry) => {
			const text = `${entry.message ?? ''} ${JSON.stringify(entry.fields, (_key, value: unknown) => {
				if (typeof value === 'bigint') return value.toString();
				if (value instanceof Error) return value.message;
				return value;
			})}`;
			const namesUser = /user_?id|userId|ownerId|wearerId/i.test(text);
			const namesPreset =
				presetKeys.some((key) => text.includes(`"${key}":"`)) ||
				PRESET_BANNER_CODES.some((code) => text.includes(`"${code}"`));
			return namesUser && namesPreset;
		});
		expect(pairing).toEqual([]);
	});

	async function sessionReady(): Promise<SessionData> {
		const created = await createTestAccount(harness);
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: created.token, version: 1, ip: '127.0.0.1'})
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
		await withRules([{id: 'preset_everyone', limits: values}], [], body, (rule) => ({
			...rule,
			limits: {...rule.limits, ...values},
		}));
	}

	/**
	 * Runs `body` with `extra` rules after the current ones (each current rule passed through `change`), and
	 * `traits` defined. The configuration is put back after.
	 */
	async function withRules(
		extra: LimitConfigSnapshot['rules'],
		traits: Array<string>,
		body: () => Promise<void>,
		change: (rule: LimitConfigSnapshot['rules'][number]) => LimitConfigSnapshot['rules'][number] = (rule) => rule,
	) {
		const admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (rules: LimitConfigSnapshot['rules'], traitDefinitions: Array<string>) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions, rules}})
				.expect(200)
				.execute();
		};
		const defined = current.limit_config.traitDefinitions;
		await write([...current.limit_config.rules.map(change), ...extra], [...new Set([...defined, ...traits])]);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules, defined);
		}
	}
});
