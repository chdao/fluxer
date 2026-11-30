// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {CLEAR_BATCH_SIZE, CLEAR_NAMEPLATE_WEARERS_TASK, parseClearJob} from '@app/api/cosmetics/CosmeticsCleanup';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateImageService} from '@app/api/cosmetics/NameplateImageService';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting, primePersonalById} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {
	PERSONAL_JOBS_KEY,
	PERSONAL_RETIRED_KEY,
	PERSONAL_SETTLE_KEY,
	PersonalRetirement,
} from '@app/api/cosmetics/PersonalRetirement';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {GuildMemberEventService} from '@app/api/guild/services/member/GuildMemberEventService';
import {acceptInvite, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {canonicalizePurgeUrl} from '@app/api/infrastructure/CachePurgePaths';
import type {IPurgeQueue} from '@app/api/infrastructure/CachePurgeQueue';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getCacheService, getUserCacheService} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {
	createTestWorkerHelpers,
	type QueuedWorkerJob,
	SyncTaskWorkerService,
} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {deleteAccount, setPendingDeletionAt} from '@app/api/user/tests/UserTestUtils';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {settlePersonalNameplates} from '@app/api/worker/tasks/SettlePersonalNameplates';
import {findLaneForTask} from '@app/api/worker/WorkerLaneConfig';
import {workerTasks} from '@app/api/worker/WorkerTaskRegistry';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {
	NAMEPLATE_FLAGS,
	NAMEPLATE_HEIGHT,
	NAMEPLATE_WIDTH,
	PERSONAL_CRON_BATCH,
	PERSONAL_JOB_RETRY_MS,
	PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
	PERSONAL_NAMEPLATE_SETTLE_MS,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
import type {PersonalNameplateResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';
import {z} from 'zod';

type Rgb = readonly [number, number, number];
const RED: Rgb = [220, 30, 30];
const BLUE: Rgb = [30, 60, 220];
const GREEN: Rgb = [30, 200, 60];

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

/**
 * Today's `ClearJobPayload` (origin/main before personal banners), kept as a copy: what an old worker parses a
 * clearing job with during a rolling deploy.
 */
const OldSnowflake = z
	.string()
	.regex(/^\d{1,20}$/)
	.transform((value) => BigInt(value));
const OldClearJobPayload = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('source_left'), userId: OldSnowflake, sourceGuildId: OldSnowflake}),
	z.object({kind: z.literal('nameplate_deleted'), nameplateId: OldSnowflake}),
	z.object({kind: z.literal('blocked'), guildId: OldSnowflake, nameplateId: OldSnowflake}),
	z.object({kind: z.literal('font_deleted'), fontId: OldSnowflake}),
]);

class RecordingPurgeQueue implements IPurgeQueue {
	readonly urls: Array<string> = [];
	async addUrls(urls: Array<string>): Promise<void> {
		this.urls.push(...urls);
	}
}

interface World {
	owner: TestAccount;
	wearer: TestAccount;
	/** The wearer's communities: `guilds[0]` first, then two more. */
	guilds: Array<GuildResponse>;
	banner: PersonalNameplateResponse;
}

/** Every job queued in this file, for the file-wide checks at its end. */
const everyJob: Array<QueuedWorkerJob> = [];
/** Every storage deletion seen in this file, and whether the cron was running. */
const deletions: Array<{key: string; fromCron: boolean}> = [];
const logs = new PersonalLogAudit();
const knownUserIds = new Set<string>();
const knownBannerValues = new Set<string>();

describe('Personal banners: jobs, the ledger, the cron, the checked deletion, account deletion', () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	let inCron = false;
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
		logs.install();
		const storage = harness.storageService;
		const deleteObject = storage.deleteObject.bind(storage);
		vi.spyOn(storage, 'deleteObject').mockImplementation(async (bucket, key) => {
			deletions.push({key, fromCron: inCron});
			await deleteObject(bucket, key);
		});
		const deleteMedia = NameplateImageService.prototype.deleteMedia;
		vi.spyOn(NameplateImageService.prototype, 'deleteMedia').mockImplementation(async function (
			this: NameplateImageService,
			id,
			hash,
		) {
			deletions.push({key: `deleteMedia:${id}`, fromCron: inCron});
			await deleteMedia.call(this, id, hash);
		});
		world = await createWorld();
	});

	afterEach(() => {
		everyJob.push(...worker.recorded);
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		knownUserIds.add(created.userId);
		return created;
	}

	async function join(guild: GuildResponse, owner: TestAccount, member: TestAccount) {
		const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
	}

	function remember(banner: PersonalNameplateResponse): PersonalNameplateResponse {
		knownBannerValues.add(banner.id);
		knownBannerValues.add(banner.asset.replace(/^a_/, ''));
		return banner;
	}

	async function upload(image: string, member = world.wearer): Promise<PersonalNameplateResponse> {
		return remember(
			await createBuilder<PersonalNameplateResponse>(harness, member.token)
				.post('/users/@me/nameplates')
				.body({image})
				.expect(HTTP_STATUS.OK)
				.execute(),
		);
	}

	async function replace(image: string, slot = 0, member = world.wearer): Promise<PersonalNameplateResponse> {
		return remember(
			await createBuilder<PersonalNameplateResponse>(harness, member.token)
				.put(`/users/@me/nameplates/${slot}`)
				.body({image})
				.expect(HTTP_STATUS.OK)
				.execute(),
		);
	}

	async function remove(slot = 0, member = world.wearer): Promise<void> {
		await createBuilder(harness, member.token)
			.delete(`/users/@me/nameplates/${slot}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
	}

	function wear(guild: GuildResponse, id: string | null, member = world.wearer) {
		return createBuilder<GuildMemberResponse>(harness, member.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body({personal_nameplate_id: id});
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const wearer = await account();
		const guilds: Array<GuildResponse> = [];
		for (let index = 0; index < 3; index++) {
			const guild = await createGuild(harness, owner.token, `Banner Club ${index}`);
			await join(guild, owner, wearer);
			guilds.push(guild);
		}
		const banner = remember(
			await createBuilder<PersonalNameplateResponse>(harness, wearer.token)
				.post('/users/@me/nameplates')
				.body({image: await still(RED)})
				.expect(HTTP_STATUS.OK)
				.execute(),
		);
		return {owner, wearer, guilds, banner};
	}

	async function wearEverywhere(): Promise<void> {
		for (const guild of world.guilds) {
			await wear(guild, world.banner.id).expect(HTTP_STATUS.OK).execute();
		}
	}

	async function setFlags(guild: GuildResponse, flags: number) {
		const id = createGuildID(BigInt(guild.id));
		const current = await guildRepository.findUnique(id);
		await guildRepository.upsertPartial(id, {nameplate_flags: flags}, current!.toRow());
	}

	async function block(guild: GuildResponse, ids: Array<string>) {
		await createBuilder(harness, world.owner.token)
			.put(`/guilds/${guild.id}/nameplate-blocklist`)
			.body({nameplate_ids: ids})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	/** One cron run, as if `offsetMs` had passed since now. */
	async function cron(offsetMs: number, purgeQueue: IPurgeQueue = new RecordingPurgeQueue()) {
		inCron = true;
		try {
			return await settlePersonalNameplates({clock: () => Date.now() + offsetMs, purgeQueue});
		} finally {
			inCron = false;
		}
	}

	function memberUpdates(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: unknown}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE')
			.map((params) => ({guildId: params.guildId.toString(), data: params.data as GuildMemberResponse}));
	}

	function personalJobs() {
		return worker.recorded.filter(
			(job) => job.taskType === CLEAR_NAMEPLATE_WEARERS_TASK && String(job.payload.kind).startsWith('personal_'),
		);
	}

	async function sortedSet(key: string): Promise<Array<string>> {
		return harness.kvProvider.zrangebyscore(key, '-inf', '+inf');
	}

	function keyOf(banner: {id: string; asset: string}): string {
		return `nameplates/${banner.id}/${banner.asset.replace(/^a_/, '')}`;
	}

	function stored(key: string): boolean {
		return harness.storageService.hasObject(Config.s3.buckets.cdn, key);
	}

	const userId = () => createUserID(BigInt(world.wearer.userId));
	const bannerId = () => BigInt(world.banner.id);

	test('replace_job_dispatches_only_where_displayed', async () => {
		await wearEverywhere();
		await setFlags(world.guilds[2]!, NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES);
		const replaced = await replace(await still(BLUE));
		expect(personalJobs().map((job) => job.payload)).toEqual([
			{kind: 'personal_replaced', nameplateId: world.banner.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await drain();
		const updates = memberUpdates(dispatchGuild);
		expect(updates.map((update) => update.guildId).sort()).toEqual([world.guilds[0]!.id, world.guilds[1]!.id].sort());
		for (const update of updates) {
			expect(update.data.cosmetics?.nameplate).toEqual({id: world.banner.id, asset: replaced.asset, personal: true});
		}
		// Done: off the ledger.
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
	});

	test('replace_job_reads_the_row_not_the_cache', async () => {
		await wearEverywhere();
		const old = await nameplates.getById(bannerId());
		const replaced = await replace(await still(BLUE));
		// This process's cache still holds the old picture, as another process's would.
		primePersonalById({...old!});
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await drain();
		const updates = memberUpdates(dispatchGuild);
		expect(updates).toHaveLength(3);
		for (const update of updates) expect(update.data.cosmetics?.nameplate?.asset).toBe(replaced.asset);
	});

	test('replace_job_reads_each_community_once_per_update', async () => {
		await wearEverywhere();
		await replace(await still(BLUE));
		const findUnique = vi.spyOn(GuildRepository.prototype, 'findUnique');
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await drain();
		expect(memberUpdates(dispatchGuild)).toHaveLength(3);
		// One fresh read per update, which both the display check and the member update use.
		const reads = findUnique.mock.calls.map(([guildId]) => guildId.toString()).sort();
		expect(reads).toEqual(world.guilds.map((guild) => guild.id).sort());
	});

	test('settle_pass_overwrites_an_update_built_from_a_stale_cache', async () => {
		await wear(world.guilds[0]!, world.banner.id).expect(HTTP_STATUS.OK).execute();
		const old = await nameplates.getById(bannerId());
		const replaced = await replace(await still(BLUE));
		await drain();
		expect(await sortedSet(PERSONAL_SETTLE_KEY)).toEqual([world.banner.id]);

		// A second process, whose cache still holds the old picture, sends an update built from it.
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		primePersonalById({...old!});
		const guildId = createGuildID(BigInt(world.guilds[0]!.id));
		const member = await guildRepository.getMember(guildId, userId());
		await new GuildMemberEventService(getGatewayService(), getUserCacheService()).dispatchGuildMemberUpdate({
			guildId,
			member: member!,
			requestCache: createRequestCache(),
		});
		expect(memberUpdates(dispatchGuild).at(-1)!.data.cosmetics?.nameplate?.asset).toBe(world.banner.asset);

		// Not yet due: nothing.
		expect(await cron(PERSONAL_NAMEPLATE_SETTLE_MS / 2)).toMatchObject({settled: 0});
		expect(personalJobs()).toHaveLength(1);
		const run = await cron(PERSONAL_NAMEPLATE_SETTLE_MS + 1_000);
		expect(run).toMatchObject({settled: 1});
		expect(personalJobs().map((job) => job.payload)).toEqual([
			{kind: 'personal_replaced', nameplateId: world.banner.id, ledgerAt: expect.stringMatching(/^\d+$/)},
			{kind: 'personal_replaced', nameplateId: world.banner.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		expect(await sortedSet(PERSONAL_SETTLE_KEY)).toEqual([]);
		await drain();
		const last = memberUpdates(dispatchGuild).at(-1)!;
		expect(last.guildId).toBe(world.guilds[0]!.id);
		expect(last.data.cosmetics?.nameplate?.asset).toBe(replaced.asset);
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
	});

	test('retired_picture_is_deleted_after_grace_only', async () => {
		const original = world.banner;
		await replace(await still(BLUE));
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(original)]);
		const early = new RecordingPurgeQueue();
		expect(await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS / 2, early)).toMatchObject({
			retiredDeleted: 0,
			retiredKept: 0,
		});
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(original)]);
		expect(stored(keyOf(original))).toBe(true);
		expect(early.urls).toEqual([]);

		const purge = new RecordingPurgeQueue();
		expect(await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000, purge)).toMatchObject({
			retiredDeleted: 1,
			retiredKept: 0,
		});
		expect(stored(keyOf(original))).toBe(false);
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([]);
		expect(purge.urls).toEqual([`${Config.endpoints.media}/${keyOf(original)}.webp`]);
		// The purge queue turns that URL into prefixes without the extension or query, for both spellings of the
		// hash, so the animated URL clients fetch (`a_{digest}.webp?animated=true`) is purged with it.
		const media = Config.endpoints.media.replace(/^https?:\/\//, '').replace(/\/+$/, '');
		const digest = original.asset.replace(/^a_/, '');
		expect(canonicalizePurgeUrl(purge.urls[0]!)).toEqual([
			`${media}/nameplates/${original.id}/${digest}`,
			`${media}/nameplates/${original.id}/a_${digest}`,
		]);
	});

	test('retired_picture_named_again_is_kept', async () => {
		const red = world.banner;
		const blue = await replace(await still(BLUE));
		// Red again: its key is current once more, and blue is retired.
		await replace(await still(RED));
		expect((await sortedSet(PERSONAL_RETIRED_KEY)).sort()).toEqual([keyOf(red), keyOf(blue)].sort());
		const run = await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000);
		expect(run).toMatchObject({retiredDeleted: 1, retiredKept: 1});
		expect(stored(keyOf(red))).toBe(true);
		expect(stored(keyOf(blue))).toBe(false);
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([]);
	});

	test('same_picture_reuploaded_into_the_slot_survives_its_old_deletion', async () => {
		await remove();
		await drain();
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(world.banner)]);
		const again = await upload(await still(RED));
		expect(again).toMatchObject({id: world.banner.id, asset: world.banner.asset, slot: 0});
		expect(await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000)).toMatchObject({
			retiredDeleted: 0,
			retiredKept: 1,
		});
		expect(stored(keyOf(again))).toBe(true);
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([]);
	});

	test('a_failed_first_upload_leaves_no_slot_without_its_by_id_row', async () => {
		const fresh = await account();
		const freshId = createUserID(BigInt(fresh.userId));
		// The by-id row cannot be written: no slot may name the new id, or the cron (finding no owner) would delete
		// its picture unchecked and the delete job (finding no slot) would leave the slot `deleting` for good.
		vi.spyOn(NameplateRepository.prototype, 'createPersonalById').mockRejectedValueOnce(new Error('db down'));
		await createBuilder(harness, fresh.token)
			.post('/users/@me/nameplates')
			.body({image: await still(BLUE)})
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		expect((await personal.listSlots(freshId)).filter((row) => row.state !== 'empty')).toEqual([]);
		const [orphan] = await sortedSet(PERSONAL_RETIRED_KEY);
		expect(orphan).toMatch(/^nameplates\/\d+\/[0-9a-f]{8}$/);
		expect(stored(orphan!)).toBe(true);
		expect(await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000)).toMatchObject({retiredDeleted: 1});
		expect(stored(orphan!)).toBe(false);

		// The slot row cannot be written: the by-id row is there, unavailable, so the cron's check finds the owner.
		vi.spyOn(PersonalNameplateRepository.prototype, 'upsertSlot').mockRejectedValueOnce(new Error('db down'));
		await createBuilder(harness, fresh.token)
			.post('/users/@me/nameplates')
			.body({image: await still(BLUE)})
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		const [second] = await sortedSet(PERSONAL_RETIRED_KEY);
		const secondId = BigInt(second!.split('/')[1]!);
		expect(await nameplates.getById(secondId)).toMatchObject({owner_id: BigInt(fresh.userId), available: false});
		expect(await personal.listSlots(freshId)).toEqual([]);
		expect(await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000)).toMatchObject({retiredDeleted: 1});
		expect(stored(second!)).toBe(false);

		// The next upload works, is shown, and can be deleted all the way to an empty slot.
		const banner = await upload(await still(BLUE), fresh);
		expect(banner.slot).toBe(0);
		expect(stored(keyOf(banner))).toBe(true);
		expect(await nameplates.getById(BigInt(banner.id))).toMatchObject({available: true, hash: banner.asset});
		await remove(0, fresh);
		await drain();
		expect(await personal.getSlot(freshId, 0)).toMatchObject({state: 'empty', hash: null});
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
	});

	test('a_retire_just_after_the_cron_check_is_not_erased', async () => {
		// Red is current, and was retired a while ago (a replace away, then back): the cron keeps it.
		await harness.kvProvider.zadd(PERSONAL_RETIRED_KEY, Date.now() - 1_000, keyOf(world.banner));
		const cache = getCacheService();
		const lockKey = `cosmetics:personal:${world.wearer.userId}`;
		let retiredAgainAt = 0;
		// A replace waiting on the slot lock takes it as soon as the cron lets go, and retires red again.
		const locks = {
			acquireLock: cache.acquireLock.bind(cache),
			async releaseLock(key: string, token: string): Promise<boolean> {
				const released = await cache.releaseLock(key, token);
				if (key === lockKey && retiredAgainAt === 0) {
					retiredAgainAt = Date.now();
					await new PersonalRetirement(harness.kvProvider).retirePicture(bannerId(), world.banner.asset);
				}
				return released;
			},
		};
		inCron = true;
		try {
			expect(
				await settlePersonalNameplates({clock: Date.now, purgeQueue: new RecordingPurgeQueue(), locks}),
			).toMatchObject({retiredKept: 1, retiredDeleted: 0});
		} finally {
			inCron = false;
		}
		expect(retiredAgainAt).toBeGreaterThan(0);
		// That retire stands: red is due again after the grace, so it is deleted once nothing names it.
		expect(
			await harness.kvProvider.zrangebyscore(
				PERSONAL_RETIRED_KEY,
				retiredAgainAt + PERSONAL_NAMEPLATE_RETIRE_GRACE_MS - 1_000,
				'+inf',
			),
		).toEqual([keyOf(world.banner)]);
	});

	test('delete_job_clears_every_wearer_then_empties_the_slot_and_keeps_the_id', async () => {
		await wearEverywhere();
		await block(world.guilds[1]!, [world.banner.id]);
		// The block's own job takes it off there first.
		await drain();
		await remove();
		expect(personalJobs().map((job) => job.payload)).toEqual([
			{kind: 'personal_deleted', nameplateId: world.banner.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await drain();
		// One update per membership that wore it (the blocked community's was cleared by its block already).
		const updates = memberUpdates(dispatchGuild);
		expect(updates.map((update) => update.guildId).sort()).toEqual([world.guilds[0]!.id, world.guilds[2]!.id].sort());
		for (const update of updates) expect(update.data.cosmetics ?? null).toBeNull();
		for (const guild of world.guilds) {
			const member = await guildRepository.getMember(createGuildID(BigInt(guild.id)), userId());
			expect(member!.personalNameplateId).toBeNull();
		}
		expect(await nameplates.listWearers(bannerId(), undefined, CLEAR_BATCH_SIZE)).toEqual([]);
		expect(await personal.getSlot(userId(), 0)).toMatchObject({state: 'empty', hash: null, version: 3});
		expect(await nameplates.getById(bannerId())).toMatchObject({
			guild_id: PERSONAL_SCOPE,
			owner_id: BigInt(world.wearer.userId),
			available: false,
		});
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(world.banner)]);
		// The picture is still stored until the cron's checked deletion.
		expect(stored(keyOf(world.banner))).toBe(true);

		const next = await upload(await still(GREEN));
		expect(next).toMatchObject({id: world.banner.id, slot: 0});
		await wear(world.guilds[0]!, next.id).expect(HTTP_STATUS.OK).execute();
		await wear(world.guilds[1]!, next.id)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
	});

	test('blocked_personal_id_stays_blocked_through_replace_and_reupload', async () => {
		await block(world.guilds[0]!, [world.banner.id]);
		await wear(world.guilds[0]!, world.banner.id)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
		const replaced = await replace(await still(BLUE));
		expect(replaced.id).toBe(world.banner.id);
		await drain();
		await wear(world.guilds[0]!, world.banner.id)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
		await remove();
		await drain();
		const again = await upload(await still(GREEN));
		expect(again.id).toBe(world.banner.id);
		await wear(world.guilds[0]!, again.id)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
		const guild = await guildRepository.findUnique(createGuildID(BigInt(world.guilds[0]!.id)));
		expect(guild!.nameplateBlocklist.has(bannerId())).toBe(true);
	});

	test('lost_job_is_queued_again_from_the_ledger', async () => {
		await wear(world.guilds[0]!, world.banner.id).expect(HTTP_STATUS.OK).execute();
		await remove();
		// The job is lost (a redeploy, a crash): the worker never runs it.
		worker.clear();
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([`deleted:${world.banner.id}`]);
		expect(await cron(PERSONAL_JOB_RETRY_MS - 5_000)).toMatchObject({requeued: 0});
		expect(personalJobs()).toEqual([]);
		expect(await cron(PERSONAL_JOB_RETRY_MS + 1_000)).toMatchObject({requeued: 1});
		expect(personalJobs().map((job) => job.payload)).toEqual([
			{kind: 'personal_deleted', nameplateId: world.banner.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		// Queued again, it is due once more later if it is lost again.
		expect(
			await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, Date.now() + PERSONAL_JOB_RETRY_MS, '+inf'),
		).toEqual([`deleted:${world.banner.id}`]);
		await drain();
		expect(await personal.getSlot(userId(), 0)).toMatchObject({state: 'empty', hash: null});
		const member = await guildRepository.getMember(createGuildID(BigInt(world.guilds[0]!.id)), userId());
		expect(member!.personalNameplateId).toBeNull();
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
		expect(await cron(3 * PERSONAL_JOB_RETRY_MS)).toMatchObject({requeued: 0});
		expect(personalJobs()).toHaveLength(1);
	});

	test('first_replace_job_finishing_does_not_drop_the_settle_jobs_ledger_entry', async () => {
		await wear(world.guilds[0]!, world.banner.id).expect(HTTP_STATUS.OK).execute();
		await replace(await still(BLUE));
		const [first] = personalJobs();
		// The settle pass queues the second copy (same entry, due later) while the first has not finished.
		expect(await cron(PERSONAL_NAMEPLATE_SETTLE_MS + 1_000)).toMatchObject({settled: 1});
		expect(personalJobs()).toHaveLength(2);
		// The first finishes; the second is lost (a redeploy, a crash).
		worker.clear();
		await clearNameplateWearers(first!.payload, createTestWorkerHelpers());
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([`replaced:${world.banner.id}`]);
		expect(
			await cron(PERSONAL_NAMEPLATE_SETTLE_MS + PERSONAL_JOB_RETRY_MS + 2_000, new RecordingPurgeQueue()),
		).toMatchObject({requeued: 1});
		expect(personalJobs().map((job) => job.payload.kind)).toEqual(['personal_replaced']);
		await drain();
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
	});

	test('a_requeued_delete_after_the_slot_was_reused_leaves_the_new_banner_alone', async () => {
		await remove();
		await drain();
		const again = await upload(await still(BLUE));
		await wear(world.guilds[0]!, again.id).expect(HTTP_STATUS.OK).execute();
		// A copy of the old job delivered late (a redelivery, or the ledger's copy of a job that ran meanwhile).
		await worker.addJob(CLEAR_NAMEPLATE_WEARERS_TASK, {kind: 'personal_deleted', nameplateId: again.id});
		await drain();
		expect(await personal.getSlot(userId(), 0)).toMatchObject({state: 'active', hash: again.asset});
		expect(await nameplates.getById(bannerId())).toMatchObject({available: true, hash: again.asset});
		const member = await guildRepository.getMember(createGuildID(BigInt(world.guilds[0]!.id)), userId());
		expect(member!.personalNameplateId).toBe(bannerId());
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(world.banner)]);
	});

	test('old_worker_unknown_kind_is_harmless', async () => {
		const payloads = [
			{kind: 'personal_replaced', nameplateId: world.banner.id},
			{kind: 'personal_deleted', nameplateId: world.banner.id},
			{kind: 'personal_display_changed', guildId: world.guilds[0]!.id},
		];
		for (const payload of payloads) {
			// The old worker's parse refuses each new kind (its handler throws, so the job is retried and then
			// dead-lettered); a new worker takes it.
			expect(OldClearJobPayload.safeParse(payload).success, payload.kind).toBe(false);
			expect(parseClearJob(payload).kind).toBe(payload.kind);
		}
		// An old worker dropped the delete: the slot stays `deleting`, and the ledger queues the job again.
		await remove();
		worker.clear();
		expect(await personal.getSlot(userId(), 0)).toMatchObject({state: 'deleting'});
		expect(await cron(PERSONAL_JOB_RETRY_MS + 1_000)).toMatchObject({requeued: 1});
		await drain();
		expect(await personal.getSlot(userId(), 0)).toMatchObject({state: 'empty'});
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
	});

	test('display_changed_job_runs_the_display_walk_and_leaves_the_ledger', async () => {
		await harness.kvProvider.zadd(PERSONAL_JOBS_KEY, Date.now() - 1_000, `display:${world.guilds[0]!.id}`);
		expect(await cron(0)).toMatchObject({requeued: 1});
		expect(personalJobs().map((job) => job.payload)).toEqual([
			{kind: 'personal_display_changed', guildId: world.guilds[0]!.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		await drain();
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
	});

	test('no_personal_job_uses_run_at', async () => {
		await wearEverywhere();
		await replace(await still(BLUE));
		await remove();
		await cron(PERSONAL_NAMEPLATE_SETTLE_MS + 1_000);
		await cron(PERSONAL_JOB_RETRY_MS + 1_000);
		await drain();
		const jobs = [...everyJob, ...worker.recorded];
		expect(jobs.length).toBeGreaterThan(0);
		for (const job of jobs) {
			expect(job.runAt, JSON.stringify(job.payload)).toBeUndefined();
			expect(job.options?.runAt, JSON.stringify(job.payload)).toBeUndefined();
		}
	});

	test('cron_run_is_bounded', async () => {
		const due = Date.now() - 1_000;
		const settle: Array<string | number> = [];
		const retired: Array<string | number> = [];
		const ledger: Array<string | number> = [];
		for (let index = 0; index < 1_000; index++) {
			const id = 1_445_000_000_000_100_000n + BigInt(index);
			settle.push(due, id.toString());
			// Earliest first: the run takes the first PERSONAL_CRON_BATCH of these.
			retired.push(due - 1_000 + index, `nameplates/${id}/0123abcd`);
			ledger.push(due, `deleted:${id}`);
			// Real banners for the ones this run takes, deleted (unavailable, slot gone), so each goes through the
			// owner's lock and the checked path rather than the no-row shortcut.
			if (index < PERSONAL_CRON_BATCH) {
				await nameplates.createPersonalById({
					nameplate_id: id,
					guild_id: PERSONAL_SCOPE,
					owner_id: BigInt(world.wearer.userId),
					slot: index + 1,
					hash: '0123abcd',
					animated: false,
					available: false,
				});
			}
		}
		await harness.kvProvider.zadd(PERSONAL_SETTLE_KEY, ...settle);
		await harness.kvProvider.zadd(PERSONAL_RETIRED_KEY, ...retired);
		await harness.kvProvider.zadd(PERSONAL_JOBS_KEY, ...ledger);
		const before = worker.recorded.length;
		const run = await cron(0);
		expect(run).toEqual({
			settled: PERSONAL_CRON_BATCH,
			retiredDeleted: PERSONAL_CRON_BATCH,
			retiredKept: 0,
			requeued: PERSONAL_CRON_BATCH,
			guildTagsRequeued: 0,
		});
		const queued = worker.recorded.slice(before);
		expect(queued.length).toBeLessThanOrEqual(2 * PERSONAL_CRON_BATCH);
		for (const job of queued) {
			expect(job.taskType).toBe(CLEAR_NAMEPLATE_WEARERS_TASK);
			expect(job.runAt).toBeUndefined();
		}
		expect(await harness.kvProvider.zcard(PERSONAL_SETTLE_KEY)).toBe(1_000 - PERSONAL_CRON_BATCH);
		expect(await harness.kvProvider.zcard(PERSONAL_RETIRED_KEY)).toBe(1_000 - PERSONAL_CRON_BATCH);
		expect((await sortedSet(PERSONAL_RETIRED_KEY))[0]).toBe(
			`nameplates/${1_445_000_000_000_100_000n + BigInt(PERSONAL_CRON_BATCH)}/0123abcd`,
		);
		// Requeued entries stay on the ledger, due again later; the settle pass ledgers each job it queues.
		expect(await harness.kvProvider.zrangebyscore(PERSONAL_JOBS_KEY, '-inf', Date.now())).toHaveLength(
			1_000 - PERSONAL_CRON_BATCH,
		);
		// Both the cron and the jobs it queues run on the batch lane.
		expect(findLaneForTask('settlePersonalNameplates')).toBe('batch');
		expect(findLaneForTask(CLEAR_NAMEPLATE_WEARERS_TASK)).toBe('batch');
		expect(workerTasks.settlePersonalNameplates).toBeTypeOf('function');
	});

	test('account_deletion_retires_every_slot_and_removes_the_rows', async () => {
		await wear(world.guilds[0]!, world.banner.id).expect(HTTP_STATUS.OK).execute();
		const replaced = await replace(await still(BLUE));
		await drain();
		await deleteAccount(harness, world.wearer.token, world.wearer.password);
		await setPendingDeletionAt(harness, world.wearer.userId, new Date(Date.now() - 60_000));
		await createBuilderWithoutAuth(harness)
			.post(`/test/worker/process-pending-deletion/${world.wearer.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(await personal.listSlots(userId())).toEqual([]);
		expect(await nameplates.getById(bannerId())).toMatchObject({available: false});
		expect((await sortedSet(PERSONAL_RETIRED_KEY)).sort()).toEqual([keyOf(world.banner), keyOf(replaced)].sort());
		// Memberships went with the account: no personal job.
		expect(personalJobs().filter((job) => job.payload.kind === 'personal_deleted')).toEqual([]);
		expect(stored(keyOf(replaced))).toBe(true);
		expect(await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000)).toMatchObject({retiredDeleted: 2});
		expect(stored(keyOf(replaced))).toBe(false);
	});

	test('an_animated_pictures_still_goes_with_it_on_every_personal_path', async () => {
		const animatedOf = async (first: Rgb, second: Rgb) => {
			const frame = (colour: Rgb) => {
				const raw = Buffer.alloc(NAMEPLATE_WIDTH * NAMEPLATE_HEIGHT * 3);
				for (let i = 0; i < raw.length; i += 3) raw.set(colour, i);
				return raw;
			};
			const gif = await sharp(Buffer.concat([frame(first), frame(second)]), {
				raw: {width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT * 2, channels: 3, pageHeight: NAMEPLATE_HEIGHT},
			})
				.gif({delay: [100, 100], loop: 0})
				.toBuffer();
			return `data:image/gif;base64,${gif.toString('base64')}`;
		};
		const stillKeyOf = (banner: {id: string; asset: string}) =>
			`nameplate-stills/${banner.id}/${banner.asset.replace(/^a_/, '')}`;
		const both = (banner: {id: string; asset: string}) => [stored(keyOf(banner)), stored(stillKeyOf(banner))];
		const afterGrace = () => cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000);

		// The replace path: the old animation and its still go once the cron's checked deletion runs.
		const first = await replace(await animatedOf(RED, BLUE));
		expect(first.asset).toMatch(/^a_/);
		expect(both(first)).toEqual([true, true]);
		const second = await replace(await animatedOf(GREEN, RED));
		await drain();
		expect(both(first)).toEqual([true, true]);
		await afterGrace();
		expect(both(first)).toEqual([false, false]);
		expect(both(second)).toEqual([true, true]);

		// The owner's delete (an admin's personal_nameplate profile reset does the same).
		await remove();
		await drain();
		await afterGrace();
		expect(both(second)).toEqual([false, false]);

		// Account deletion.
		const third = await upload(await animatedOf(BLUE, GREEN));
		expect(both(third)).toEqual([true, true]);
		await deleteAccount(harness, world.wearer.token, world.wearer.password);
		await setPendingDeletionAt(harness, world.wearer.userId, new Date(Date.now() - 60_000));
		await createBuilderWithoutAuth(harness)
			.post(`/test/worker/process-pending-deletion/${world.wearer.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		await afterGrace();
		expect(both(third)).toEqual([false, false]);
	});

	test('account_deletion_is_retried_when_the_banner_cleanup_fails', async () => {
		// A transient failure (a KV or database error, or the slot lock held past its wait) fails the deletion job, so
		// the worker retries it; logging and going on would leave the banners available and their pictures stored.
		await wear(world.guilds[0]!, world.banner.id).expect(HTTP_STATUS.OK).execute();
		const replaced = await replace(await still(BLUE));
		await drain();
		await deleteAccount(harness, world.wearer.token, world.wearer.password);
		await setPendingDeletionAt(harness, world.wearer.userId, new Date(Date.now() - 60_000));
		const listSlots = vi
			.spyOn(PersonalNameplateRepository.prototype, 'listSlots')
			.mockRejectedValueOnce(new Error('db down'));
		await createBuilderWithoutAuth(harness)
			.post(`/test/worker/process-pending-deletion/${world.wearer.userId}`)
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		const failure = logs.entries.find((entry) => entry.message === 'Failed to delete personal name banners');
		expect(failure?.fields).toMatchObject({userId: BigInt(world.wearer.userId)});
		// Nothing of the banners was removed yet: the slot is still there and its banner still available.
		listSlots.mockRestore();
		expect(await personal.listSlots(userId())).toHaveLength(1);
		expect(await nameplates.getById(bannerId())).toMatchObject({available: true});

		// The retry finishes the job.
		await createBuilderWithoutAuth(harness)
			.post(`/test/worker/process-pending-deletion/${world.wearer.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(await personal.listSlots(userId())).toEqual([]);
		expect(await nameplates.getById(bannerId())).toMatchObject({available: false});
		expect((await sortedSet(PERSONAL_RETIRED_KEY)).sort()).toEqual([keyOf(world.banner), keyOf(replaced)].sort());
	});

	test('a_failed_by_id_write_leaves_no_picture_the_next_replace_forgets', async () => {
		const red = world.banner;
		vi.spyOn(NameplateRepository.prototype, 'setPersonalById').mockRejectedValueOnce(new Error('db down'));
		await createBuilder(harness, world.wearer.token)
			.put('/users/@me/nameplates/0')
			.body({image: await still(BLUE)})
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		// The slot names blue, the by-id row still red: both are named, so the cron keeps (and forgets) them.
		await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000);
		expect(stored(keyOf(red))).toBe(true);
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([]);
		// The next replace retires both what the slot and what the by-id row named.
		const green = await replace(await still(GREEN));
		const retired = await sortedSet(PERSONAL_RETIRED_KEY);
		expect(retired).toContain(keyOf(red));
		expect(retired).not.toContain(keyOf(green));
		await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000);
		expect(stored(keyOf(red))).toBe(false);
		expect(stored(keyOf(green))).toBe(true);
	});

	test('no_personal_picture_is_deleted_directly', async () => {
		const start = deletions.length;
		await wearEverywhere();
		await replace(await still(BLUE));
		await remove();
		await drain();
		await cron(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS + 1_000);
		const isPersonal = (entry: {key: string}) =>
			entry.key.startsWith('nameplates/') || entry.key.startsWith('deleteMedia:');
		// This test's own actions: a replace, a delete, its job and the cron, which deletes both pictures.
		const own = deletions.slice(start).filter(isPersonal);
		expect(own).toHaveLength(2);
		expect(own.filter((entry) => !entry.fromCron)).toEqual([]);
		// And everything the tests before it did, when the whole file runs.
		expect(deletions.filter(isPersonal).filter((entry) => !entry.fromCron)).toEqual([]);
	});

	test('logs_never_pair_user_and_personal_banner', async () => {
		// The worker's own line for the new kinds: the job payload names the banner, never a user.
		await wear(world.guilds[0]!, world.banner.id).expect(HTTP_STATUS.OK).execute();
		const workerLogs: Array<{fields: unknown; message?: string}> = [];
		const record = (fields: unknown, message?: string) => workerLogs.push({fields, message});
		const helpers = createTestWorkerHelpers({
			logger: {
				trace: record,
				debug: record,
				info: record,
				warn: record,
				error: record,
				fatal: record,
				child() {
					return this;
				},
			} as never,
		});
		await replace(await still(BLUE));
		worker.clear();
		await clearNameplateWearers({kind: 'personal_replaced', nameplateId: world.banner.id}, helpers);
		await remove();
		worker.clear();
		await clearNameplateWearers({kind: 'personal_deleted', nameplateId: world.banner.id}, helpers);
		const cleared = workerLogs.filter((entry) => entry.message === 'Cleared member cosmetics');
		expect(cleared).toHaveLength(2);
		for (const entry of cleared) expect(JSON.stringify(entry.fields)).not.toContain(world.wearer.userId);

		expect(logs.entries.length).toBeGreaterThan(0);
		expect(logs.pairing(knownUserIds, knownBannerValues)).toEqual([]);

		// The audit itself catches a pairing, by key and by value.
		const audit = new PersonalLogAudit();
		audit.entries.push(
			{level: 'info', fields: {userId: 1n, detail: {nameplateId: 2n}}, message: 'by key'},
			{level: 'info', fields: {note: `${world.wearer.userId} wears ${world.banner.id}`}, message: 'by value'},
			{level: 'info', fields: {userId: 1n}, message: 'a user alone'},
		);
		expect(audit.pairing([world.wearer.userId], [world.banner.id]).map((entry) => entry.message)).toEqual([
			'by key',
			'by value',
		]);
	});
});
