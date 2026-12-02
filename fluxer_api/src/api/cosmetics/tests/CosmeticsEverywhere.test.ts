// SPDX-License-Identifier: AGPL-3.0-or-later

import {createAdminWithAcls} from '@app/api/admin/tests/AdminTestUtils';
import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {CLEAR_BATCH_SIZE} from '@app/api/cosmetics/CosmeticsCleanup';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild, leaveGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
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
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {CosmeticsEverywhereResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const EVERYWHERE_TASK = 'applyCosmeticsEverywhere';
const CLEAR_TASK = 'clearNameplateWearers';
const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const INSTANCE_BANNER = 1420000000000000501n;
const SOURCE_BANNER = 1420000000000000601n;
const FONT_ID = 1420000000000000701n;

/**
 * `owner` owns every community. `wearer` is a member of `source` (which owns `SOURCE_BANNER`) and of the four
 * `targets`, so of five communities in all.
 */
interface World {
	owner: TestAccount;
	wearer: TestAccount;
	source: GuildResponse;
	targets: Array<GuildResponse>;
}

describe('Cosmetics set everywhere', () => {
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
		worker = new SyncTaskWorkerService(
			{[EVERYWHERE_TASK]: applyCosmeticsEverywhere, [CLEAR_TASK]: clearNameplateWearers},
			{deferred: true},
		);
		setInjectedWorkerService(worker);
		world = await createWorld();
		await nameplates.create(banner(INSTANCE_SCOPE, INSTANCE_BANNER));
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

	async function join(guild: GuildResponse, member: TestAccount) {
		const invite = await createChannelInvite(harness, world.owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const wearer = await account();
		const source = await createGuild(harness, owner.token, 'Source');
		const targets: Array<GuildResponse> = [];
		for (let index = 1; index <= 4; index++) targets.push(await createGuild(harness, owner.token, `Target ${index}`));
		world = {owner, wearer, source, targets};
		for (const guild of [source, ...targets]) await join(guild, wearer);
		return world;
	}

	function everywhere(body: Record<string, unknown>, member = world.wearer) {
		return createBuilder<CosmeticsEverywhereResponse>(harness, member.token)
			.put('/users/@me/cosmetics/everywhere')
			.body(body);
	}

	async function block(guild: GuildResponse, nameplateId: bigint) {
		await createBuilder(harness, world.owner.token)
			.put(`/guilds/${guild.id}/nameplate-blocklist`)
			.body({nameplate_ids: [nameplateId.toString()]})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function stored(member: TestAccount, guild: GuildResponse) {
		return guilds.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	async function wornNameplate(guild: GuildResponse, member = world.wearer): Promise<string | null> {
		return (await stored(member, guild))?.nameplateId?.toString() ?? null;
	}

	async function wornFont(guild: GuildResponse, member = world.wearer): Promise<string | null> {
		return (await stored(member, guild))?.nameFontId?.toString() ?? null;
	}

	async function wearers(nameplateId: bigint): Promise<Array<string>> {
		const rows = await nameplates.listWearers(nameplateId, undefined, CLEAR_BATCH_SIZE);
		return rows.map((row) => `${row.guild_id}:${row.user_id}`).sort();
	}

	async function drain(maxJobs?: number) {
		const result = await worker.drain(maxJobs === undefined ? {} : {maxJobs});
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE')
			.map((params) => ({guildId: params.guildId.toString(), data: params.data as GuildMemberResponse}));
	}

	const all = () => [world.source, ...world.targets];

	test('everywhere_answers_guild_and_skipped_counts', async () => {
		const [t1, t2, t3, t4] = world.targets;
		await block(t1!, INSTANCE_BANNER);
		await block(t3!, INSTANCE_BANNER);
		worker.clear();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		const answer = await everywhere({nameplate_id: INSTANCE_BANNER.toString(), name_font_id: FONT_ID.toString()})
			.expect(202)
			.execute();
		expect(answer).toEqual({guild_count: 3, skipped_count: 2, hidden_count: 0});
		// Nothing is written until the job runs.
		expect(await wornNameplate(world.source)).toBeNull();
		expect(worker.byTask(EVERYWHERE_TASK)).toHaveLength(1);

		await drain();
		for (const guild of [world.source, t2!, t4!]) {
			expect(await wornNameplate(guild)).toBe(INSTANCE_BANNER.toString());
			expect(await wornFont(guild)).toBe(FONT_ID.toString());
		}
		// A community that blocks the banner is skipped whole: neither the banner nor the font.
		for (const guild of [t1!, t3!]) {
			expect(await wornNameplate(guild)).toBeNull();
			expect(await wornFont(guild)).toBeNull();
		}
		expect(await wearers(INSTANCE_BANNER)).toEqual(
			[world.source, t2!, t4!].map((guild) => `${guild.id}:${world.wearer.userId}`).sort(),
		);
		const updates = memberUpdates(dispatchGuild);
		expect(updates.map((update) => update.guildId).sort()).toEqual([world.source.id, t2!.id, t4!.id].sort());
		for (const update of updates) {
			expect(update.data.cosmetics?.nameplate?.id).toBe(INSTANCE_BANNER.toString());
		}
	});

	test('everywhere_font_only_skips_nothing', async () => {
		await block(world.targets[0]!, INSTANCE_BANNER);
		const answer = await everywhere({name_font_id: FONT_ID.toString()}).expect(202).execute();
		expect(answer).toEqual({guild_count: 5, skipped_count: 0, hidden_count: 0});
		await drain();
		for (const guild of all()) expect(await wornFont(guild)).toBe(FONT_ID.toString());
	});

	test('everywhere_null_removes_everywhere', async () => {
		await everywhere({nameplate_id: SOURCE_BANNER.toString(), name_font_id: FONT_ID.toString()}).expect(202).execute();
		await drain();
		for (const guild of all()) expect(await wornNameplate(guild)).toBe(SOURCE_BANNER.toString());
		// A block does not stop taking a banner off.
		await block(world.targets[1]!, SOURCE_BANNER);
		await drain();

		const answer = await everywhere({nameplate_id: null}).expect(202).execute();
		expect(answer).toEqual({guild_count: 5, skipped_count: 0, hidden_count: 0});
		await drain();
		for (const guild of all()) {
			expect(await wornNameplate(guild)).toBeNull();
			// An omitted field is unchanged.
			expect(await wornFont(guild)).toBe(FONT_ID.toString());
		}
		expect(await wearers(SOURCE_BANNER)).toEqual([]);
	});

	test('everywhere_applies_to_guilds_joined_later', async () => {
		// Changed by charles/fluxer-native#1541: "Use in all communities" is a standing choice, worn when the
		// membership is made (spec Q5 overruled). The answer still counts the communities the user is in now.
		const later = await createGuild(harness, world.owner.token, 'Joined Later');
		const answer = await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		expect(answer).toEqual({guild_count: 5, skipped_count: 0, hidden_count: 0});
		// Joined after the 202, before the job ran.
		await join(later, world.wearer);
		await drain();
		for (const guild of all()) expect(await wornNameplate(guild)).toBe(INSTANCE_BANNER.toString());
		expect(await wornNameplate(later)).toBe(INSTANCE_BANNER.toString());
	});

	test('everywhere_job_rechecks_each_guild_before_writing', async () => {
		const answer = await everywhere({nameplate_id: SOURCE_BANNER.toString()}).expect(202).execute();
		expect(answer).toEqual({guild_count: 5, skipped_count: 0, hidden_count: 0});
		// The user leaves the source community after the 202 and before the job runs.
		await leaveGuild(harness, world.wearer.token, world.source.id);
		// Only the "set everywhere" job: the leave's own clearing job must not be what saves the day.
		expect(worker.pending[0]?.taskType).toBe(EVERYWHERE_TASK);
		await drain(1);
		for (const guild of world.targets) expect(await wornNameplate(guild)).toBeNull();
		expect(await wearers(SOURCE_BANNER)).toEqual([]);
		await drain();
	});

	test('everywhere_job_rechecks_a_block_applied_after_the_202', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		await block(world.targets[2]!, INSTANCE_BANNER);
		await drain(1);
		expect(await wornNameplate(world.targets[2]!)).toBeNull();
		expect(await wornNameplate(world.targets[0]!)).toBe(INSTANCE_BANNER.toString());
		await drain();
	});

	function putMine(guild: GuildResponse, body: Record<string, unknown>) {
		return createBuilder<GuildMemberResponse>(harness, world.wearer.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	/** Takes the queued "set everywhere" jobs off the queue, to run them by hand in any order. */
	function takeEverywhereJobs() {
		const jobs = worker.pending.filter((job) => job.taskType === EVERYWHERE_TASK);
		worker.clear();
		expect(jobs).toHaveLength(2);
		return jobs.map((job) => () => applyCosmeticsEverywhere(job.payload, createTestWorkerHelpers()));
	}

	test('everywhere_later_request_wins_when_jobs_run_in_reverse', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		await everywhere({nameplate_id: SOURCE_BANNER.toString()}).expect(202).execute();
		const [first, second] = takeEverywhereJobs();
		// The later request's job runs first; the earlier one is delivered (or redelivered) after it.
		await second!();
		await first!();
		for (const guild of all()) expect(await wornNameplate(guild)).toBe(SOURCE_BANNER.toString());
		expect(await wearers(INSTANCE_BANNER)).toEqual([]);
	});

	test('everywhere_jobs_running_together_end_with_the_later_choice', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		await everywhere({nameplate_id: SOURCE_BANNER.toString()}).expect(202).execute();
		const [first, second] = takeEverywhereJobs();
		await Promise.all([second!(), first!()]);
		for (const guild of all()) expect(await wornNameplate(guild)).toBe(SOURCE_BANNER.toString());
	});

	test('everywhere_later_request_supersedes_only_the_fields_it_sets', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		await everywhere({name_font_id: FONT_ID.toString()}).expect(202).execute();
		const [first, second] = takeEverywhereJobs();
		await second!();
		await first!();
		for (const guild of all()) {
			expect(await wornNameplate(guild)).toBe(INSTANCE_BANNER.toString());
			expect(await wornFont(guild)).toBe(FONT_ID.toString());
		}
	});

	test('everywhere_job_keeps_a_single_guild_choice_made_after_the_request', async () => {
		const [t1] = world.targets;
		await everywhere({nameplate_id: INSTANCE_BANNER.toString(), name_font_id: FONT_ID.toString()})
			.expect(202)
			.execute();
		// Made after the 202, before the job ran: only the banner is chosen here.
		await putMine(t1!, {nameplate_id: SOURCE_BANNER.toString()});
		await drain();
		expect(await wornNameplate(t1!)).toBe(SOURCE_BANNER.toString());
		// The field the single-guild choice left alone still comes from "set everywhere".
		expect(await wornFont(t1!)).toBe(FONT_ID.toString());
		for (const guild of all().filter((guild) => guild.id !== t1!.id)) {
			expect(await wornNameplate(guild)).toBe(INSTANCE_BANNER.toString());
		}
	});

	test('everywhere_request_after_a_single_guild_choice_overwrites_it', async () => {
		const [t1] = world.targets;
		await putMine(t1!, {nameplate_id: SOURCE_BANNER.toString()});
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		await drain();
		for (const guild of all()) expect(await wornNameplate(guild)).toBe(INSTANCE_BANNER.toString());
	});

	async function adminSends(method: 'delete' | 'patch', path: string, body?: Record<string, unknown>) {
		const admin = await createAdminWithAcls(harness, [AdminACLs.COSMETICS_UPDATE, AdminACLs.COSMETICS_DELETE]);
		const builder = createBuilder(harness, admin.token)[method](path);
		if (body) builder.body(body);
		await builder.expect(method === 'delete' ? HTTP_STATUS.NO_CONTENT : HTTP_STATUS.OK).execute();
	}

	/** Runs the queued clearing jobs at once, as a worker would while a "set everywhere" job is still running. */
	async function runQueuedClears() {
		for (const job of worker.pending.filter((entry) => entry.taskType === CLEAR_TASK)) {
			await clearNameplateWearers(job.payload, createTestWorkerHelpers());
		}
	}

	async function expectWornNowhere() {
		for (const guild of all()) {
			expect(await wornNameplate(guild)).toBeNull();
			expect(await wornFont(guild)).toBeNull();
		}
		expect(await wearers(INSTANCE_BANNER)).toEqual([]);
		expect(await wearers(SOURCE_BANNER)).toEqual([]);
		expect(await fonts.listWearers(FONT_ID, undefined, CLEAR_BATCH_SIZE)).toEqual([]);
	}

	test('admin_deletes_while_everywhere_jobs_are_queued_are_not_reapplied', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		await everywhere({name_font_id: FONT_ID.toString()}).expect(202).execute();
		await adminSends('delete', `/admin/cosmetics/nameplates/${INSTANCE_BANNER}`);
		await adminSends('delete', `/admin/cosmetics/fonts/${FONT_ID}`);
		// The clearing jobs are queued behind the "set everywhere" jobs, which run first and re-check.
		expect(worker.pending.map((job) => job.taskType)).toEqual([
			EVERYWHERE_TASK,
			EVERYWHERE_TASK,
			CLEAR_TASK,
			CLEAR_TASK,
		]);
		await drain(2);
		await expectWornNowhere();
		await drain();
		expect(await nameplates.getById(INSTANCE_BANNER)).toBeNull();
		expect(await fonts.get(FONT_ID)).toBeNull();
	});

	test('admin_guild_banner_delete_while_everywhere_job_is_queued_is_not_reapplied', async () => {
		const admin = await createAdminWithAcls(harness, [AdminACLs.ASSET_PURGE]);
		await everywhere({nameplate_id: SOURCE_BANNER.toString()}).expect(202).execute();
		await createBuilder(harness, admin.token)
			.delete(`/admin/guilds/${world.source.id}/nameplates/${SOURCE_BANNER}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await drain(1);
		await expectWornNowhere();
		await drain();
		expect(await nameplates.getById(SOURCE_BANNER)).toBeNull();
	});

	test('admin_font_disable_while_everywhere_job_is_queued_is_not_reapplied', async () => {
		await everywhere({name_font_id: FONT_ID.toString()}).expect(202).execute();
		await adminSends('patch', `/admin/cosmetics/fonts/${FONT_ID}`, {available: false});
		await drain();
		await expectWornNowhere();
	});

	test('admin_banner_delete_while_everywhere_job_is_writing_is_not_reapplied', async () => {
		await everywhere({nameplate_id: INSTANCE_BANNER.toString()}).expect(202).execute();
		const addWearer = NameplateRepository.prototype.addWearer;
		let raced = false;
		vi.spyOn(NameplateRepository.prototype, 'addWearer').mockImplementation(async function (
			this: NameplateRepository,
			nameplateId: bigint,
			guildId: bigint,
			userId: bigint,
		) {
			if (!raced) {
				raced = true;
				// The first community's wear has passed its check and is not indexed yet: the admin deletes the
				// banner, and its clearing job walks the wearer index before this write lands.
				await adminSends('delete', `/admin/cosmetics/nameplates/${INSTANCE_BANNER}`);
				await runQueuedClears();
			}
			return addWearer.call(this, nameplateId, guildId, userId);
		});
		await drain(1);
		expect(raced).toBe(true);
		await expectWornNowhere();
		await drain();
		await expectWornNowhere();
	});

	test('admin_font_delete_while_everywhere_job_is_writing_is_not_reapplied', async () => {
		await everywhere({name_font_id: FONT_ID.toString()}).expect(202).execute();
		const addWearer = CosmeticFontRepository.prototype.addWearer;
		let raced = false;
		vi.spyOn(CosmeticFontRepository.prototype, 'addWearer').mockImplementation(async function (
			this: CosmeticFontRepository,
			fontId: bigint,
			guildId: bigint,
			userId: bigint,
		) {
			if (!raced) {
				raced = true;
				await adminSends('delete', `/admin/cosmetics/fonts/${FONT_ID}`);
				await runQueuedClears();
			}
			return addWearer.call(this, fontId, guildId, userId);
		});
		await drain(1);
		expect(raced).toBe(true);
		await expectWornNowhere();
		await drain();
		await expectWornNowhere();
	});

	test('everywhere_refuses_what_may_not_be_worn_anywhere', async () => {
		await everywhere({nameplate_id: '1420000000000000999'})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await everywhere({name_font_id: '1420000000000000999'})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_COSMETIC_FONT)
			.execute();
		// A community banner worn by a non-member of its community looks like an unknown id.
		const outsider = await account();
		await join(world.targets[0]!, outsider);
		await everywhere({nameplate_id: SOURCE_BANNER.toString()}, outsider)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		expect(worker.byTask(EVERYWHERE_TASK)).toEqual([]);
	});

	test('everywhere_with_no_guilds_answers_zero', async () => {
		const loner = await account();
		const answer = await everywhere({nameplate_id: INSTANCE_BANNER.toString()}, loner).expect(202).execute();
		expect(answer).toEqual({guild_count: 0, skipped_count: 0, hidden_count: 0});
		expect(worker.byTask(EVERYWHERE_TASK)).toEqual([]);
	});

	function limitedEverywhere(member = world.wearer) {
		return everywhere({name_font_id: FONT_ID.toString()}, member).header(ENABLE_RATE_LIMITS, 'true');
	}

	async function setTraits(member: TestAccount, traits: Array<string>) {
		const admin = await createAdminWithAcls(harness, [AdminACLs.USER_UPDATE_TRAITS]);
		await createBuilder(harness, admin.token)
			.put(`/admin/users/${member.userId}/traits`)
			.body({traits})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function expectEverywhereLimited(limit: number, member = world.wearer) {
		const {response, json} = await limitedEverywhere(member).expect(429).executeWithResponse();
		const body = json as unknown as {code: string; retry_after: number; global: boolean};
		expect(body.code).toBe(APIErrorCodes.RATE_LIMITED);
		expect(body.global).toBe(false);
		expect(body.retry_after).toBeGreaterThan(0);
		expect(body.retry_after).toBeLessThanOrEqual(60);
		expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
		expect(response.headers.get('X-RateLimit-Limit')).toBe(String(limit));
		expect(response.headers.get('X-RateLimit-Scope')).toBe('user');
	}

	test('everywhere_limit_is_3_a_minute_by_default', async () => {
		for (let index = 0; index < 3; index++) await limitedEverywhere().expect(202).execute();
		expect(worker.byTask(EVERYWHERE_TASK)).toHaveLength(3);
		await expectEverywhereLimited(3);
		// Refused before anything is recorded or queued, and refusals do not use the budget.
		expect(worker.byTask(EVERYWHERE_TASK)).toHaveLength(3);
		await expectEverywhereLimited(3);
		expect(worker.byTask(EVERYWHERE_TASK)).toHaveLength(3);
		// Another user has a budget of their own.
		const other = await account();
		await join(world.targets[0]!, other);
		await limitedEverywhere(other).expect(202).execute();
	});

	test('raising_member_cosmetics_everywhere_per_minute_applies_at_once', async () => {
		for (let index = 0; index < 3; index++) await limitedEverywhere().expect(202).execute();
		await expectEverywhereLimited(3);
		const restore = await setLimitOverride(harness, {member_cosmetics_everywhere_per_minute: 5});
		try {
			await limitedEverywhere().expect(202).execute();
			await limitedEverywhere().expect(202).execute();
			await expectEverywhereLimited(5);
			expect(worker.byTask(EVERYWHERE_TASK)).toHaveLength(5);
		} finally {
			await restore();
		}
	});

	test('a_trait_rule_for_member_cosmetics_everywhere_per_minute_applies_to_those_users_only', async () => {
		const restore = await setLimitOverride(harness, {member_cosmetics_everywhere_per_minute: 5}, {traits: ['tester']});
		try {
			await setTraits(world.wearer, ['tester']);
			const other = await account();
			await join(world.targets[0]!, other);
			for (let index = 0; index < 5; index++) await limitedEverywhere().expect(202).execute();
			await expectEverywhereLimited(5);
			for (let index = 0; index < 3; index++) await limitedEverywhere(other).expect(202).execute();
			await expectEverywhereLimited(3, other);
		} finally {
			await restore();
		}
	});

	test('member_cosmetics_everywhere_per_minute_0_turns_the_button_off', async () => {
		const restore = await setLimitOverride(harness, {member_cosmetics_everywhere_per_minute: 0});
		try {
			await limitedEverywhere().expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
			expect(worker.byTask(EVERYWHERE_TASK)).toEqual([]);
		} finally {
			await restore();
		}
	});
});
