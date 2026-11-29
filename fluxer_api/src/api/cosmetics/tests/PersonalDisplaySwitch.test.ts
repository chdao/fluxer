// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {CLEAR_NAMEPLATE_WEARERS_TASK} from '@app/api/cosmetics/CosmeticsCleanup';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {PERSONAL_JOBS_KEY} from '@app/api/cosmetics/PersonalRetirement';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getUserRepository} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {createTestWorkerHelpers, SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {settlePersonalNameplates} from '@app/api/worker/tasks/SettlePersonalNameplates';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {
	NAMEPLATE_FLAG_FLIPS,
	NAMEPLATE_FLAGS,
	NAMEPLATE_HEIGHT,
	NAMEPLATE_WIDTH,
	PERSONAL_JOB_RETRY_MS,
} from '@fluxer/constants/src/CosmeticsConstants';
import type {PersonalNameplateResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const HIDE = NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES;
const EXTERNAL = NAMEPLATE_FLAGS.HIDE_EXTERNAL_NAMEPLATES;
/** The fallback every seeded wearer has in its `nameplate_id` slot (a denormalised hash; resolve reads no row). */
const FALLBACK_ID = 1_469_000_000_000_000_001n;
const FALLBACK_HASH = '0123abcd';
const FIRST_SEEDED_USER = 1_460_000_000_000_000_000n;
const FIRST_SEEDED_BANNER = 1_470_000_000_000_000_000n;
/** A wearer index row whose member is gone. */
const STALE_USER = 1_465_000_000_000_000_000n;
const STALE_BANNER = 1_475_000_000_000_000_000n;

async function still(): Promise<string> {
	const png = await sharp({
		create: {width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT, channels: 3, background: {r: 200, g: 40, b: 90}},
	})
		.png()
		.toBuffer();
	return `data:image/png;base64,${png.toString('base64')}`;
}

interface World {
	owner: TestAccount;
	/** A member without `MANAGE_GUILD`. */
	plain: TestAccount;
	/** Wears their own personal banner in `guild`, with the fallback in the community slot. */
	wearer: TestAccount;
	guild: GuildResponse;
	banner: PersonalNameplateResponse;
}

interface AuditLogResponse {
	audit_log_entries: Array<{
		action_type: number;
		changes?: Array<{key: string; old_value?: unknown; new_value?: unknown}>;
	}>;
}

describe('Personal banners: the community display switch', () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
	const personal = new PersonalNameplateRepository();
	const guildRepository = new GuildRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		clearPersonalNameplateCacheForTesting();
		worker = new SyncTaskWorkerService({[CLEAR_NAMEPLATE_WEARERS_TASK]: clearNameplateWearers}, {deferred: true});
		setInjectedWorkerService(worker);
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

	async function createWorld(): Promise<World> {
		const owner = await account();
		const plain = await account();
		const wearer = await account();
		const guild = await createGuild(harness, owner.token, 'Banner Club');
		for (const member of [plain, wearer]) {
			const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
			await acceptInvite(harness, member.token, invite.code);
		}
		const banner = await createBuilder<PersonalNameplateResponse>(harness, wearer.token)
			.post('/users/@me/nameplates')
			.body({image: await still()})
			.expect(HTTP_STATUS.OK)
			.execute();
		await createBuilder(harness, wearer.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body({personal_nameplate_id: banner.id})
			.expect(HTTP_STATUS.OK)
			.execute();
		// The fallback, written straight into the community slot.
		const current = await guildRepository.getMember(guildIdOf(guild), createUserID(BigInt(wearer.userId)));
		await guildRepository.upsertMember(
			{...current!.toRow(), nameplate_id: FALLBACK_ID, nameplate_hash: FALLBACK_HASH},
			current!.toRow(),
		);
		worker.clear();
		return {owner, plain, wearer, guild, banner};
	}

	function guildIdOf(guild: GuildResponse): GuildID {
		return createGuildID(BigInt(guild.id));
	}

	function patch(flags: number, token = world.owner.token) {
		return createBuilder<GuildResponse>(harness, token)
			.patch(`/guilds/${world.guild.id}`)
			.body({nameplate_flags: flags});
	}

	async function stored(): Promise<number> {
		return (await guildRepository.findUnique(guildIdOf(world.guild)))!.nameplateFlags;
	}

	async function setStored(flags: number): Promise<void> {
		const current = await guildRepository.findUnique(guildIdOf(world.guild));
		await guildRepository.upsertPartial(guildIdOf(world.guild), {nameplate_flags: flags}, current!.toRow());
	}

	function displayJobs() {
		return worker.recorded.filter(
			(job) => job.taskType === CLEAR_NAMEPLATE_WEARERS_TASK && job.payload.kind === 'personal_display_changed',
		);
	}

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	function events(dispatchGuild: ReturnType<typeof vi.spyOn>, event: string) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === event);
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		return events(dispatchGuild, 'GUILD_MEMBER_UPDATE').map((params) => ({
			guildId: params.guildId.toString(),
			data: params.data as GuildMemberResponse,
		}));
	}

	/**
	 * `count - 1` more wearers of their own personal banners in the community, written straight into the tables (the
	 * real wearer is the first), plus one wearer index row whose member is gone. Each has the fallback too.
	 */
	async function seedWearers(count: number): Promise<Map<string, string>> {
		const guildId = guildIdOf(world.guild);
		const template = await guildRepository.getMember(guildId, createUserID(BigInt(world.wearer.userId)));
		const userRow = (await getUserRepository().findUnique(createUserID(BigInt(world.wearer.userId))))!.toRow();
		const byId = (await nameplates.getById(BigInt(world.banner.id)))!;
		const worn = new Map<string, string>([[world.wearer.userId, world.banner.id]]);
		for (let index = 0; index < count - 1; index++) {
			const userId = createUserID(FIRST_SEEDED_USER + BigInt(index));
			const bannerId = FIRST_SEEDED_BANNER + BigInt(index);
			await getUserRepository().create({
				...userRow,
				user_id: userId,
				username: `wearer_${index}`,
				email: `wearer_${index}@example.com`,
			});
			await nameplates.createPersonalById({...byId, nameplate_id: bannerId, owner_id: userId});
			await guildRepository.upsertMember({...template!.toRow(), user_id: userId, personal_nameplate_id: bannerId});
			await nameplates.addWearer(bannerId, guildId, userId);
			await personal.addGuildWearer(guildId, userId, bannerId);
			worn.set(userId.toString(), bannerId.toString());
		}
		await nameplates.addWearer(STALE_BANNER, guildId, createUserID(STALE_USER));
		await personal.addGuildWearer(guildId, createUserID(STALE_USER), STALE_BANNER);
		return worn;
	}

	async function guildWearerIds(): Promise<Array<string>> {
		const ids: Array<string> = [];
		let after: UserID | undefined;
		for (;;) {
			const page = await personal.listGuildWearers(guildIdOf(world.guild), after, 100);
			ids.push(...page.map((row) => row.user_id.toString()));
			if (page.length < 100) return ids;
			after = createUserID(page[page.length - 1]!.user_id);
		}
	}

	test('patch_needs_manage_guild', async () => {
		await patch(HIDE, world.plain.token).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		expect(await stored()).toBe(0);
		expect(displayJobs()).toEqual([]);
	});

	test('patch_sets_and_clears_bit_0', async () => {
		const hidden = await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		expect(hidden.nameplate_flags).toBe(HIDE);
		expect(await stored()).toBe(HIDE);
		const shown = await patch(0).expect(HTTP_STATUS.OK).execute();
		// Sent as 0, never left out: a GUILD_UPDATE is merged into the guild the gateway (and a client) holds.
		expect(shown.nameplate_flags).toBe(0);
		expect(await stored()).toBe(0);
		const fetched = await createBuilder<GuildResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(fetched.nameplate_flags).toBe(0);
	});

	test('guild_update_after_clearing_carries_0', async () => {
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		await patch(0).expect(HTTP_STATUS.OK).execute();
		const updates = events(dispatchGuild, 'GUILD_UPDATE');
		expect(updates).toHaveLength(2);
		// The gateway merges each GUILD_UPDATE into the guild it holds: without the key, it would keep 1.
		expect((updates[1]!.data as GuildResponse).nameplate_flags).toBe(0);
		// And so does a PATCH of something else, while the flag is 0.
		await createBuilder(harness, world.owner.token)
			.patch(`/guilds/${world.guild.id}`)
			.body({name: 'Renamed Club'})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect((events(dispatchGuild, 'GUILD_UPDATE').at(-1)!.data as GuildResponse).nameplate_flags).toBe(0);
	});

	test('guild_update_carries_nameplate_flags', async () => {
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		const updates = events(dispatchGuild, 'GUILD_UPDATE');
		expect(updates).toHaveLength(1);
		expect((updates[0]!.data as GuildResponse).nameplate_flags).toBe(HIDE);
	});

	test('audit_guild_update_names_nameplate_flags', async () => {
		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		const log = await createBuilder<AuditLogResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${AuditLogActionType.GUILD_UPDATE}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		const changes = log.audit_log_entries.flatMap((entry) => entry.changes ?? []);
		expect(changes.find((change) => change.key === 'nameplate_flags')).toMatchObject({
			old_value: 0,
			new_value: HIDE,
		});
	});

	test('bit_1_and_unknown_bits_are_refused', async () => {
		// Without nameplate_flags_mask only bit 0 is taken, as before flag banners: bit 2 (4) is refused too.
		for (const flags of [EXTERNAL, 4, HIDE | EXTERNAL, HIDE | 4, 8, 16]) {
			await patch(flags).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
			expect(await stored(), String(flags)).toBe(0);
		}
		expect(displayJobs()).toEqual([]);
	});

	test('patch_keeps_bits_it_does_not_set', async () => {
		// Bit 1 set by hand (as #1494 or an admin would): a PATCH of bit 0 keeps it.
		await setStored(EXTERNAL);
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const hidden = await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		expect(hidden.nameplate_flags).toBe(HIDE | EXTERNAL);
		expect(await stored()).toBe(HIDE | EXTERNAL);
		expect((events(dispatchGuild, 'GUILD_UPDATE').at(-1)!.data as GuildResponse).nameplate_flags).toBe(HIDE | EXTERNAL);
		const shown = await patch(0).expect(HTTP_STATUS.OK).execute();
		expect(shown.nameplate_flags).toBe(EXTERNAL);
		expect(await stored()).toBe(EXTERNAL);
		expect((events(dispatchGuild, 'GUILD_UPDATE').at(-1)!.data as GuildResponse).nameplate_flags).toBe(EXTERNAL);
		// A PATCH without the field keeps every bit.
		await createBuilder(harness, world.owner.token)
			.patch(`/guilds/${world.guild.id}`)
			.body({name: 'Renamed Club'})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(await stored()).toBe(EXTERNAL);
	});

	test('flip_resends_every_wearer_and_removes_stale_index_rows', async () => {
		const worn = await seedWearers(250);
		const memberWrites = [
			vi.spyOn(GuildRepository.prototype, 'patchMemberIfPresent'),
			vi.spyOn(GuildRepository.prototype, 'upsertMember'),
		];
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		expect(displayJobs().map((job) => job.payload)).toEqual([
			{kind: 'personal_display_changed', guildId: world.guild.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([
			`display:${world.guild.id}`,
		]);
		await drain();
		const hidden = memberUpdates(dispatchGuild);
		expect(hidden).toHaveLength(250);
		expect(new Set(hidden.map((update) => update.data.user.id))).toEqual(new Set(worn.keys()));
		for (const update of hidden) {
			expect(update.guildId).toBe(world.guild.id);
			expect(update.data.cosmetics?.nameplate).toEqual({id: FALLBACK_ID.toString(), asset: FALLBACK_HASH});
		}
		// The stale row is gone; every wearer's row is kept; the job is off the ledger.
		expect((await guildWearerIds()).sort()).toEqual([...worn.keys()].sort());
		expect(await nameplates.countWearers(STALE_BANNER)).toBe(0);
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([]);

		dispatchGuild.mockClear();
		await patch(0).expect(HTTP_STATUS.OK).execute();
		await drain();
		const shown = memberUpdates(dispatchGuild);
		expect(shown).toHaveLength(250);
		for (const update of shown) {
			expect(update.data.cosmetics?.nameplate).toMatchObject({id: worn.get(update.data.user.id), personal: true});
		}
		for (const write of memberWrites) expect(write).not.toHaveBeenCalled();
	});

	test('flip_back_during_the_walk_is_harmless', async () => {
		await seedWearers(250);
		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		const gateway = getGatewayService();
		const dispatchGuild = gateway.dispatchGuild.bind(gateway);
		let sent = 0;
		const seen: Array<boolean> = [];
		vi.spyOn(gateway, 'dispatchGuild').mockImplementation(async (params) => {
			await dispatchGuild(params);
			if (params.event !== 'GUILD_MEMBER_UPDATE') return;
			seen.push((params.data as GuildMemberResponse).cosmetics?.nameplate?.personal === true);
			// Halfway through the first page: the community shows personal banners again (as a second PATCH would).
			if (++sent === 50) await setStored(0);
		});
		await drain();
		expect(seen).toHaveLength(250);
		// Each update reflects the flag as it was at its own dispatch: the first 50 hid, and every update that started
		// after the flip back (past the 10 in flight), on the same page as well as the later ones, shows.
		expect(seen.slice(0, 50).every((personalShown) => !personalShown)).toBe(true);
		expect(seen.slice(60, 100).every((personalShown) => personalShown)).toBe(true);
		expect(seen.slice(100).every((personalShown) => personalShown)).toBe(true);
	});

	test('first_walk_finishing_does_not_drop_a_later_flips_ledger_entry', async () => {
		await seedWearers(3);
		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		await patch(0).expect(HTTP_STATUS.OK).execute();
		const [first, second] = displayJobs();
		expect(second).toBeDefined();
		// The first walk runs to the end; the second is lost (a redeploy, a crash) before it runs.
		worker.clear();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await clearNameplateWearers(first!.payload, createTestWorkerHelpers());
		// One entry stands for both walks: the first must not take it off while the second has not finished.
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([
			`display:${world.guild.id}`,
		]);
		const run = await settlePersonalNameplates({clock: () => Date.now() + PERSONAL_JOB_RETRY_MS + 1_000});
		expect(run.requeued).toBe(1);
		expect(displayJobs().map((job) => job.payload.kind)).toEqual(['personal_display_changed']);
		dispatchGuild.mockClear();
		await drain();
		// The walk queued again shows the personal banners, as the community now does.
		const shown = memberUpdates(dispatchGuild);
		expect(shown).toHaveLength(3);
		for (const update of shown) expect(update.data.cosmetics?.nameplate).toMatchObject({personal: true});
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([]);
	});

	test('failed_guild_update_still_walks', async () => {
		await seedWearers(3);
		const gateway = getGatewayService();
		const dispatchGuild = gateway.dispatchGuild.bind(gateway);
		vi.spyOn(gateway, 'dispatchGuild').mockImplementation(async (params) => {
			if (params.event === 'GUILD_UPDATE') throw new Error('gateway timeout');
			await dispatchGuild(params);
		});
		await patch(HIDE).expect(HTTP_STATUS.INTERNAL_SERVER_ERROR).execute();
		// The row is written, so a retried PATCH would change nothing: the walk was recorded before anything could
		// fail, and queued anyway.
		expect(await stored()).toBe(HIDE);
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([
			`display:${world.guild.id}`,
		]);
		expect(displayJobs().map((job) => job.payload)).toEqual([
			{kind: 'personal_display_changed', guildId: world.guild.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
	});

	test('failed_guild_write_keeps_the_walk_recorded', async () => {
		vi.spyOn(GuildRepository.prototype, 'upsertPartial').mockRejectedValueOnce(new Error('write failed'));
		await patch(HIDE).expect(HTTP_STATUS.INTERNAL_SERVER_ERROR).execute();
		// The write's commit status is unknown, so the walk stays on the ledger (a harmless one if nothing was written)
		// and no job is queued for it here.
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([
			`display:${world.guild.id}`,
		]);
		expect(displayJobs()).toEqual([]);
	});

	test('bad_icon_costs_no_flip', async () => {
		for (let index = 0; index < NAMEPLATE_FLAG_FLIPS.limit; index++) {
			await createBuilder(harness, world.owner.token)
				.patch(`/guilds/${world.guild.id}`)
				.body({nameplate_flags: HIDE, icon: 'data:image/png;base64,bm90IGFuIGltYWdl'})
				.expect(HTTP_STATUS.BAD_REQUEST)
				.execute();
		}
		expect(await stored()).toBe(0);
		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
	});

	test('unchanged_bit_costs_nothing', async () => {
		for (let index = 0; index < NAMEPLATE_FLAG_FLIPS.limit + 1; index++) {
			await patch(0).expect(HTTP_STATUS.OK).execute();
		}
		expect(displayJobs()).toEqual([]);
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', '+inf')).toEqual([]);
		// None of those counted: the whole budget is still there.
		for (let index = 0; index < NAMEPLATE_FLAG_FLIPS.limit; index++) {
			await patch(index % 2 === 0 ? HIDE : 0)
				.expect(HTTP_STATUS.OK)
				.execute();
		}
		expect(displayJobs()).toHaveLength(NAMEPLATE_FLAG_FLIPS.limit);
	});

	test('fifth_flip_in_ten_minutes_is_refused', async () => {
		expect(NAMEPLATE_FLAG_FLIPS).toEqual({limit: 4, windowMs: 600_000});
		for (let index = 0; index < NAMEPLATE_FLAG_FLIPS.limit; index++) {
			await patch(index % 2 === 0 ? HIDE : 0)
				.expect(HTTP_STATUS.OK)
				.execute();
		}
		expect(await stored()).toBe(0);
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const {response, json} = await patch(HIDE).expect(429).executeWithResponse();
		const body = json as unknown as {retry_after: number; global: boolean};
		expect(body.global).toBe(false);
		expect(body.retry_after).toBeGreaterThan(0);
		expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
		expect(await stored()).toBe(0);
		expect(events(dispatchGuild, 'GUILD_UPDATE')).toEqual([]);
		expect(displayJobs()).toHaveLength(NAMEPLATE_FLAG_FLIPS.limit);
		// The limit is the community's flips only: other settings still change.
		await createBuilder(harness, world.owner.token)
			.patch(`/guilds/${world.guild.id}`)
			.body({name: 'Still Renamable'})
			.expect(HTTP_STATUS.OK)
			.execute();
	});

	test('hidden_choices_are_kept', async () => {
		const worn = await seedWearers(5);
		const fetchOwn = () =>
			createBuilder<GuildMemberResponse>(harness, world.wearer.token)
				.get(`/guilds/${world.guild.id}/members/${world.wearer.userId}`)
				.expect(HTTP_STATUS.OK)
				.execute();
		await patch(HIDE).expect(HTTP_STATUS.OK).execute();
		await drain();
		// While the community hides personal banners, REST shows the fallback.
		expect((await fetchOwn()).cosmetics?.nameplate).toEqual({id: FALLBACK_ID.toString(), asset: FALLBACK_HASH});
		await patch(0).expect(HTTP_STATUS.OK).execute();
		await drain();
		for (const [userId, bannerId] of worn) {
			const member = await guildRepository.getMember(guildIdOf(world.guild), createUserID(BigInt(userId)));
			expect(member?.personalNameplateId?.toString()).toBe(bannerId);
			expect(member?.nameplateId).toBe(FALLBACK_ID);
		}
		const own = await fetchOwn();
		expect(own.cosmetics?.nameplate).toMatchObject({id: world.banner.id, personal: true});
	});
});
