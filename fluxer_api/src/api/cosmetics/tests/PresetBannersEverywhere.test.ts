// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Preset name banners, the server half (task 3): "Use in all communities" carries the preset as it carries the flag
 * (the job only marks it; the code stays in the request's record), and the standing choice holds it for communities
 * joined later. Every writer keeps at most one of a flag and a preset (preset banners spec 4.3).
 */

import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CosmeticsDefaultRepository} from '@app/api/cosmetics/CosmeticsDefaultRepository';
import {APPLY_COSMETICS_EVERYWHERE_TASK} from '@app/api/cosmetics/CosmeticsEverywhere';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getCacheService, getCosmeticsService} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {createTestWorkerHelpers, SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {INSTANCE_SCOPE, PRESET_BANNER_CODES} from '@fluxer/constants/src/CosmeticsConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import type {CosmeticsEverywhereResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const INSTANCE_NAMEPLATE_ID = 1420000000000000501n;
const INSTANCE_HASH = '1f2e3d4c';
/** A trait whose rule turns presets back on for everyone but the wearer (a trait rule can only raise a limit). */
const PRESETS_ON_TRAIT = 'test_presets_on';

interface World {
	owner: TestAccount;
	wearer: TestAccount;
	/** Every community the wearer is a member of. */
	guilds: Array<GuildResponse>;
	/** A community the wearer is not a member of yet. */
	later: GuildResponse;
}

describe('Preset banners: everywhere and the standing choice', () => {
	const logs = new PersonalLogAudit();
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
	const guildRepository = new GuildRepository();
	const defaults = new CosmeticsDefaultRepository();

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
		const wearer = await account();
		const guilds: Array<GuildResponse> = [];
		for (let index = 1; index <= 3; index++) {
			const guild = await createGuild(harness, owner.token, `Preset Place ${index}`);
			await join(guild, owner, wearer);
			guilds.push(guild);
		}
		const later = await createGuild(harness, owner.token, 'Preset Later');
		return {owner, wearer, guilds, later};
	}

	function everywhere(body: Record<string, unknown>, member = world.wearer) {
		return createBuilder<CosmeticsEverywhereResponse>(harness, member.token)
			.put('/users/@me/cosmetics/everywhere')
			.body(body);
	}

	function wear(guild: GuildResponse, body: Record<string, unknown>) {
		return createBuilder<GuildMemberResponse>(harness, world.wearer.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body);
	}

	async function stored(guild: GuildResponse, member = world.wearer) {
		return guildRepository.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	/** What the wearer's row in `guild` holds of the two drawn banners. */
	async function drawn(guild: GuildResponse): Promise<{flag: string | null; preset: string | null}> {
		const member = await stored(guild);
		return {flag: member?.flagBanner ?? null, preset: member?.presetBanner ?? null};
	}

	async function everyDrawn(guilds = world.guilds) {
		return Promise.all(guilds.map((guild) => drawn(guild)));
	}

	async function standing() {
		const row = await defaults.get(BigInt(world.wearer.userId));
		return row ? {flag: row.flag ?? null, preset: row.preset ?? null} : null;
	}

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	function everywhereJobs() {
		return worker.pending.filter((job) => job.taskType === APPLY_COSMETICS_EVERYWHERE_TASK);
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE')
			.map((params) => ({guildId: params.guildId.toString(), data: params.data as GuildMemberResponse}));
	}

	const userKey = () => `cosmetics:everywhere:${world.wearer.userId}`;

	test('everywhere_sets_the_preset_in_every_community', async () => {
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const answer = await everywhere({preset: 'ocean'}).expect(202).execute();
		expect(answer).toEqual({guild_count: 3, skipped_count: 0, hidden_count: 0});
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: 'ocean'})));
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(3);
		for (const update of updates) expect(update.data.cosmetics?.preset).toBe('ocean');
		expect(await standing()).toEqual({flag: null, preset: 'ocean'});
		// Every listed code goes through.
		for (const code of PRESET_BANNER_CODES.slice(0, 3)) {
			await everywhere({preset: code}).expect(202).execute();
			await drain();
			expect(await drawn(world.guilds[2]!), code).toEqual({flag: null, preset: code});
		}
	});

	test('everywhere_with_a_preset_counts_against_the_per_minute_limit', async () => {
		const restore = await setLimitOverride(harness, {member_cosmetics_everywhere_per_minute: 1});
		try {
			await everywhere({preset: 'ocean'}).header(ENABLE_RATE_LIMITS, 'true').expect(202).execute();
			await everywhere({preset: 'ember'}).header(ENABLE_RATE_LIMITS, 'true').expect(429).execute();
		} finally {
			await restore();
		}
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: 'ocean'})));
	});

	test('everywhere_refuses_a_preset_when_the_feature_is_off_for_the_user', async () => {
		await withRules(
			[
				{id: 'presets_off', limits: {feature_preset_banners: 0}},
				{id: 'presets_on', filters: {traits: [PRESETS_ON_TRAIT]}, limits: {feature_preset_banners: 1}},
			],
			[PRESETS_ON_TRAIT],
			async () => {
				worker.clear();
				await everywhere({preset: 'ocean'}).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
				expect(everywhereJobs()).toEqual([]);
				expect(await standing()).toBeNull();
				// Taking it off is always allowed.
				await everywhere({preset: null}).expect(202).execute();
				expect(everywhereJobs()).toHaveLength(1);
			},
		);
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: null})));
		expect(await standing()).toBeNull();
	});

	test('everywhere_and_the_standing_choice_keep_one', async () => {
		// A standing flag, then a preset everywhere: the preset alone, everywhere and in the standing choice.
		await everywhere({flag: 'CA'}).expect(202).execute();
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: 'CA', preset: null})));
		expect(await standing()).toEqual({flag: 'CA', preset: null});
		await everywhere({preset: 'ocean'}).expect(202).execute();
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: 'ocean'})));
		expect(await standing()).toEqual({flag: null, preset: 'ocean'});
		await join(world.later, world.owner, world.wearer);
		expect(await drawn(world.later)).toEqual({flag: null, preset: 'ocean'});

		// And the reverse: a flag everywhere takes the preset off everywhere and in the standing choice.
		await everywhere({flag: 'FR'}).expect(202).execute();
		await drain();
		const all = [...world.guilds, world.later];
		expect(await everyDrawn(all)).toEqual(all.map(() => ({flag: 'FR', preset: null})));
		expect(await standing()).toEqual({flag: 'FR', preset: null});
		const another = await createGuild(harness, world.owner.token, 'Preset Later Still');
		await join(another, world.owner, world.wearer);
		expect(await drawn(another)).toEqual({flag: 'FR', preset: null});
	});

	test('an_earlier_flag_job_run_late_does_not_put_the_flag_back_over_a_preset', async () => {
		worker.clear();
		await everywhere({flag: 'DE'}).expect(202).execute();
		const flagJobs = everywhereJobs();
		worker.clear();
		await everywhere({preset: 'grape'}).expect(202).execute();
		await drain();
		// The flag request's job, delivered after the preset request's: superseded for the flag everywhere.
		for (const job of flagJobs) await applyCosmeticsEverywhere(job.payload, createTestWorkerHelpers());
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: 'grape'})));
		// The reverse order of requests, the same late delivery.
		worker.clear();
		await everywhere({preset: 'topo'}).expect(202).execute();
		const presetJobs = everywhereJobs();
		worker.clear();
		await everywhere({flag: 'IT'}).expect(202).execute();
		await drain();
		for (const job of presetJobs) await applyCosmeticsEverywhere(job.payload, createTestWorkerHelpers());
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: 'IT', preset: null})));
	});

	test('a_later_choice_in_one_community_supersedes_everywhere_for_the_preset', async () => {
		worker.clear();
		await everywhere({preset: 'ocean'}).expect(202).execute();
		// Chosen again in one community before the job ran: a flag there, which takes the preset off; the job
		// leaves that community alone.
		await wear(world.guilds[0]!, {flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		await wear(world.guilds[1]!, {preset: 'ember'}).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect(await everyDrawn()).toEqual([
			{flag: 'CA', preset: null},
			{flag: null, preset: 'ember'},
			{flag: null, preset: 'ocean'},
		]);
	});

	test('a_community_joined_later_gets_the_standing_preset', async () => {
		await everywhere({preset: 'starfield', nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(202).execute();
		await drain();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await join(world.later, world.owner, world.wearer);
		expect(await drawn(world.later)).toEqual({flag: null, preset: 'starfield'});
		expect((await stored(world.later))?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		// The membership is announced with it: no update after.
		const adds = (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_ADD' && params.guildId.toString() === world.later.id);
		expect(adds).toHaveLength(1);
		expect((adds[0]!.data as GuildMemberResponse).cosmetics?.preset).toBe('starfield');
		expect(memberUpdates(dispatchGuild).filter((update) => update.guildId === world.later.id)).toEqual([]);
	});

	test('a_standing_preset_is_not_put_on_over_a_flag_or_preset_already_worn', async () => {
		// A row that already holds a drawn banner when the default is worn (the default is worn only at creation, so
		// this is the wear itself, called on a membership with a flag).
		await everywhere({preset: 'ocean'}).expect(202).execute();
		await drain();
		await join(world.later, world.owner, world.wearer);
		await wear(world.later, {flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		const worn = await getCosmeticsService().wearDefaultOnJoin(
			createGuildID(BigInt(world.later.id)),
			createUserID(BigInt(world.wearer.userId)),
		);
		expect(worn).toBeNull();
		expect(await drawn(world.later)).toEqual({flag: 'CA', preset: null});
	});

	test('not_when_the_feature_is_off_for_the_user', async () => {
		await everywhere({preset: 'ocean', nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(202).execute();
		await drain();
		await withRules(
			[
				{id: 'presets_off', limits: {feature_preset_banners: 0}},
				{id: 'presets_on', filters: {traits: [PRESETS_ON_TRAIT]}, limits: {feature_preset_banners: 1}},
			],
			[PRESETS_ON_TRAIT],
			async () => {
				await join(world.later, world.owner, world.wearer);
			},
		);
		// The other standing fields still apply; the preset is left off, and stays in the standing choice.
		expect((await stored(world.later))?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		expect(await drawn(world.later)).toEqual({flag: null, preset: null});
		expect(await standing()).toEqual({flag: null, preset: 'ocean'});
	});

	test('everywhere_with_null_clears_it_everywhere_and_in_the_standing_choice', async () => {
		await everywhere({preset: 'ocean', nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(202).execute();
		await drain();
		await everywhere({preset: null}).expect(202).execute();
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: null})));
		// The banner is kept, everywhere and in the standing choice.
		for (const guild of world.guilds) expect((await stored(guild))?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		expect(await standing()).toEqual({flag: null, preset: null});
		expect((await defaults.get(BigInt(world.wearer.userId)))?.nameplate_id).toBe(INSTANCE_NAMEPLATE_ID);
		await join(world.later, world.owner, world.wearer);
		expect(await drawn(world.later)).toEqual({flag: null, preset: null});
		// A null preset keeps a flag worn, and the standing flag.
		await everywhere({flag: 'CA'}).expect(202).execute();
		await drain();
		await everywhere({preset: null}).expect(202).execute();
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: 'CA', preset: null})));
		expect(await standing()).toEqual({flag: 'CA', preset: null});
		// The standing choice with nothing left in it is deleted.
		await everywhere({flag: null, nameplate_id: null}).expect(202).execute();
		await drain();
		expect(await defaults.get(BigInt(world.wearer.userId))).toBeNull();
	});

	test('a_job_with_a_code_no_longer_listed_skips_the_preset_and_applies_the_rest', async () => {
		worker.clear();
		await everywhere({preset: 'ocean', nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(202).execute();
		// The request's record names a code no longer listed by the time the job runs.
		const state = getCacheService();
		const record = await state.get<Record<string, unknown>>(userKey());
		expect(record?.presetValue).toBe('ocean');
		await state.set(userKey(), {...record, presetValue: 'retired'}, 60);
		await drain();
		for (const guild of world.guilds) {
			expect((await stored(guild))?.nameplateId, guild.name).toBe(INSTANCE_NAMEPLATE_ID);
			expect(await drawn(guild), guild.name).toEqual({flag: null, preset: null});
		}
		// The same for a preset alone: nothing is written.
		worker.clear();
		await everywhere({preset: 'ember'}).expect(202).execute();
		const again = await state.get<Record<string, unknown>>(userKey());
		await state.set(userKey(), {...again, presetValue: 'retired'}, 60);
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: null})));
		// And a standing choice naming one: the rest of it is still worn.
		await defaults.put({
			user_id: BigInt(world.wearer.userId),
			nameplate_id: INSTANCE_NAMEPLATE_ID,
			nameplate_source_guild_id: INSTANCE_SCOPE,
			preset: 'retired',
			updated_at: new Date(),
		});
		await join(world.later, world.owner, world.wearer);
		expect((await stored(world.later))?.nameplateId).toBe(INSTANCE_NAMEPLATE_ID);
		expect(await drawn(world.later)).toEqual({flag: null, preset: null});
	});

	test('the_job_payload_does_not_hold_the_code', async () => {
		worker.clear();
		await everywhere({preset: 'synthwave', nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(202).execute();
		const jobs = everywhereJobs();
		expect(jobs).toHaveLength(1);
		const payload = jobs[0]!.payload as Record<string, unknown>;
		expect(payload.preset).toBe(true);
		expect(JSON.stringify(payload)).not.toContain('synthwave');
		// Taking it off is marked the same way.
		worker.clear();
		await everywhere({preset: null}).expect(202).execute();
		expect((everywhereJobs()[0]!.payload as Record<string, unknown>).preset).toBe(true);
		await drain();
		expect(await everyDrawn()).toEqual(world.guilds.map(() => ({flag: null, preset: null})));
	});

	test('no_log_line_pairs_a_user_with_a_code', () => {
		expect(logs.entries.length).toBeGreaterThan(0);
		const presetKeys = ['preset', 'preset_banner', 'presetBanner', 'presetValue'];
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

	/** Runs `body` with `extra` rules after the current ones and `traits` defined; the configuration is put back after. */
	async function withRules(extra: LimitConfigSnapshot['rules'], traits: Array<string>, body: () => Promise<void>) {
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
		await write([...current.limit_config.rules, ...extra], [...new Set([...defined, ...traits])]);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules, defined);
		}
	}
});
