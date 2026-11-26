// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CLEAR_BATCH_SIZE} from '@app/api/cosmetics/CosmeticsCleanup';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {
	acceptInvite,
	addMemberRole,
	createChannelInvite,
	createGuild,
	createRole,
} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {INSTANCE_SCOPE, MAX_NAMEPLATE_BLOCKLIST} from '@fluxer/constants/src/CosmeticsConstants';
import type {NameplateBlocklistResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildAuditLogListResponse} from '@fluxer/schema/src/domains/guild/GuildAuditLogSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const TASK = 'clearNameplateWearers';
const BANNER_A = 1420000000000000501n;
const BANNER_B = 1420000000000000502n;
const BANNER_C = 1420000000000000503n;

/** `owner` owns `guild` and `elsewhere`; `wearer` and `bystander` are members of both; `admin` has MANAGE_GUILD. */
interface World {
	owner: TestAccount;
	admin: TestAccount;
	wearer: TestAccount;
	bystander: TestAccount;
	guild: GuildResponse;
	elsewhere: GuildResponse;
}

describe('Nameplate blocklist', () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const nameplates = new NameplateRepository();
	const guilds = new GuildRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		worker = new SyncTaskWorkerService({[TASK]: clearNameplateWearers}, {deferred: true});
		setInjectedWorkerService(worker);
		world = await createWorld();
		for (const id of [BANNER_A, BANNER_B, BANNER_C]) await nameplates.create(instanceBanner(id));
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	function instanceBanner(id: bigint): NameplateRow {
		return {
			guild_id: INSTANCE_SCOPE,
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

	async function createWorld(): Promise<World> {
		const owner = await account();
		const admin = await account();
		const wearer = await account();
		const bystander = await account();
		const guild = await createGuild(harness, owner.token, 'Blocking Guild');
		const elsewhere = await createGuild(harness, owner.token, 'Elsewhere');
		for (const member of [admin, wearer, bystander]) await join(guild, owner, member);
		for (const member of [wearer, bystander]) await join(elsewhere, owner, member);
		const role = await createRole(harness, owner.token, guild.id, {
			name: 'manage-guild',
			permissions: Permissions.MANAGE_GUILD.toString(),
		});
		await addMemberRole(harness, owner.token, guild.id, admin.userId, role.id);
		return {owner, admin, wearer, bystander, guild, elsewhere};
	}

	function getBlocklist(token: string, guildId = world.guild.id) {
		return createBuilder<NameplateBlocklistResponse>(harness, token).get(`/guilds/${guildId}/nameplate-blocklist`);
	}

	function putBlocklist(token: string, ids: Array<bigint | string>, guildId = world.guild.id) {
		return createBuilder<NameplateBlocklistResponse>(harness, token)
			.put(`/guilds/${guildId}/nameplate-blocklist`)
			.body({nameplate_ids: ids.map(String)});
	}

	async function wearOk(member: TestAccount, guild: GuildResponse, nameplateId: bigint) {
		await createBuilder(harness, member.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body({nameplate_id: nameplateId.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function worn(member: TestAccount, guild: GuildResponse): Promise<string | null> {
		const row = await guilds.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
		return row?.nameplateId?.toString() ?? null;
	}

	async function wearers(nameplateId: bigint): Promise<Array<string>> {
		const rows = await nameplates.listWearers(nameplateId, undefined, CLEAR_BATCH_SIZE);
		return rows.map((row) => `${row.guild_id}:${row.user_id}`).sort();
	}

	function queuedBlocks(): Array<unknown> {
		return worker.byTask(TASK).map((job) => job.payload);
	}

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	test('blocklist_needs_manage_guild', async () => {
		await getBlocklist(world.wearer.token).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		await putBlocklist(world.wearer.token, [BANNER_A])
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		const outsider = await account();
		await getBlocklist(outsider.token).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD).execute();
		await putBlocklist(outsider.token, [BANNER_A]).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD).execute();
		expect(queuedBlocks()).toEqual([]);

		expect(await getBlocklist(world.admin.token).expect(HTTP_STATUS.OK).execute()).toEqual({nameplate_ids: []});
		const written = await putBlocklist(world.admin.token, [BANNER_B, BANNER_A, BANNER_B])
			.expect(HTTP_STATUS.OK)
			.execute();
		// Stored as a set: duplicates go, the order is by id.
		expect(written).toEqual({nameplate_ids: [BANNER_A.toString(), BANNER_B.toString()]});
		expect(await getBlocklist(world.owner.token).expect(HTTP_STATUS.OK).execute()).toEqual(written);
		expect([...(await guilds.findUnique(createGuildID(BigInt(world.guild.id))))!.nameplateBlocklist].sort()).toEqual([
			BANNER_A,
			BANNER_B,
		]);
	});

	test('blocklist_max_200', async () => {
		expect(MAX_NAMEPLATE_BLOCKLIST).toBe(200);
		const ids = Array.from({length: 201}, (_, index) => 1430000000000000000n + BigInt(index));
		await putBlocklist(world.admin.token, ids)
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
		expect(await getBlocklist(world.admin.token).expect(HTTP_STATUS.OK).execute()).toEqual({nameplate_ids: []});
		const written = await putBlocklist(world.admin.token, ids.slice(0, 200)).expect(HTTP_STATUS.OK).execute();
		expect(written.nameplate_ids).toHaveLength(200);
		// An empty list lifts every block.
		expect(await putBlocklist(world.admin.token, []).expect(HTTP_STATUS.OK).execute()).toEqual({nameplate_ids: []});
	});

	test('blocklist_put_writes_guild_update_audit', async () => {
		await putBlocklist(world.admin.token, [BANNER_A]).expect(HTTP_STATUS.OK).execute();
		await putBlocklist(world.admin.token, [BANNER_A, BANNER_B]).expect(HTTP_STATUS.OK).execute();
		// Writing the same list again changes nothing and records nothing.
		await putBlocklist(world.admin.token, [BANNER_B, BANNER_A]).expect(HTTP_STATUS.OK).execute();

		const log = await createBuilder<GuildAuditLogListResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${AuditLogActionType.GUILD_UPDATE}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		const entries = log.audit_log_entries.filter((entry) =>
			entry.changes?.some((change) => change.key === 'nameplate_blocklist'),
		);
		expect(entries).toHaveLength(2);
		for (const entry of entries) {
			expect(entry).toMatchObject({
				action_type: AuditLogActionType.GUILD_UPDATE,
				target_id: world.guild.id,
				user_id: world.admin.userId,
			});
		}
		const changes = entries
			.map((entry) => entry.changes!.find((change) => change.key === 'nameplate_blocklist')!)
			.map((change) => ({old: change.old_value ?? null, new: change.new_value ?? null}));
		expect(changes).toContainEqual({old: [], new: [BANNER_A.toString()]});
		expect(changes).toContainEqual({old: [BANNER_A.toString()], new: [BANNER_A.toString(), BANNER_B.toString()]});
	});

	test('blocklist_put_enqueues_clear_for_new_ids_only', async () => {
		await putBlocklist(world.admin.token, [BANNER_A, BANNER_B]).expect(HTTP_STATUS.OK).execute();
		expect(queuedBlocks()).toEqual([
			{kind: 'blocked', guildId: world.guild.id, nameplateId: BANNER_A.toString()},
			{kind: 'blocked', guildId: world.guild.id, nameplateId: BANNER_B.toString()},
		]);
		worker.clear();
		await putBlocklist(world.admin.token, [BANNER_B, BANNER_C]).expect(HTTP_STATUS.OK).execute();
		expect(queuedBlocks()).toEqual([{kind: 'blocked', guildId: world.guild.id, nameplateId: BANNER_C.toString()}]);
		worker.clear();
		await putBlocklist(world.admin.token, [BANNER_C]).expect(HTTP_STATUS.OK).execute();
		expect(queuedBlocks()).toEqual([]);
	});

	test('blocking_clears_current_wearers_here_and_refuses_future_wears', async () => {
		await wearOk(world.wearer, world.guild, BANNER_A);
		await wearOk(world.wearer, world.elsewhere, BANNER_A);
		await putBlocklist(world.admin.token, [BANNER_A]).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect(await worn(world.wearer, world.guild)).toBeNull();
		expect(await worn(world.wearer, world.elsewhere)).toBe(BANNER_A.toString());
		await createBuilder(harness, world.bystander.token)
			.put(`/guilds/${world.guild.id}/members/@me/cosmetics`)
			.body({nameplate_id: BANNER_A.toString()})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
	});

	test('block_during_clearing_leaves_no_wearer', async () => {
		await wearOk(world.wearer, world.guild, BANNER_A);
		// The bystander's wear passes its checks (including the one after indexing) before the block lands, and
		// its member write lands after the block and before the clearing job runs: the job clears it.
		const patchMember = GuildRepository.prototype.patchMemberIfPresent;
		let raced = false;
		vi.spyOn(GuildRepository.prototype, 'patchMemberIfPresent').mockImplementation(async function (
			this: GuildRepository,
			...args: Parameters<GuildRepository['patchMemberIfPresent']>
		) {
			if (!raced && args[0].user_id === BigInt(world.bystander.userId)) {
				raced = true;
				await putBlocklist(world.admin.token, [BANNER_A]).expect(HTTP_STATUS.OK).execute();
			}
			return patchMember.apply(this, args);
		});
		await wearOk(world.bystander, world.guild, BANNER_A);
		expect(raced).toBe(true);
		expect(await worn(world.bystander, world.guild)).toBe(BANNER_A.toString());

		await drain();
		expect(await worn(world.wearer, world.guild)).toBeNull();
		expect(await worn(world.bystander, world.guild)).toBeNull();
		expect(await wearers(BANNER_A)).toEqual([]);
	});

	test('wear_racing_a_new_block_and_its_job_is_refused', async () => {
		// charles/fluxer-native#1453: the wear passed its check; the block is written and its job walks the wearer
		// index before this wear is indexed. The check after indexing sees the block and refuses the wear.
		const addWearer = NameplateRepository.prototype.addWearer;
		let raced = false;
		vi.spyOn(NameplateRepository.prototype, 'addWearer').mockImplementation(async function (
			this: NameplateRepository,
			...args: Parameters<NameplateRepository['addWearer']>
		) {
			if (!raced) {
				raced = true;
				await putBlocklist(world.admin.token, [BANNER_A]).expect(HTTP_STATUS.OK).execute();
				await drain();
			}
			return addWearer.apply(this, args);
		});
		await createBuilder(harness, world.bystander.token)
			.put(`/guilds/${world.guild.id}/members/@me/cosmetics`)
			.body({nameplate_id: BANNER_A.toString()})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
		expect(raced).toBe(true);
		expect(await worn(world.bystander, world.guild)).toBeNull();
		expect(await wearers(BANNER_A)).toEqual([]);
	});
});
