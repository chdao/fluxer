// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {createTestGuildStack} from '@app/api/channel/tests/CrosspostTestUtils';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild, leaveGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getUserRepository} from '@app/api/middleware/ServiceSingletons';
import type {GuildMember} from '@app/api/models/GuildMember';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const INSTANCE_BANNER = 1420000000000000501n;
const OTHER_INSTANCE_BANNER = 1420000000000000502n;
const EVERYWHERE_TASK = 'applyCosmeticsEverywhere';
const CLEAR_TASK = 'clearNameplateWearers';

interface World {
	owner: TestAccount;
	wearer: TestAccount;
	/** The community the wearer is removed from while a cosmetics write for that membership is in flight. */
	target: GuildResponse;
}

/**
 * S1 (review of charles/fluxer-native#1430): a cosmetics member write that races the removal of that membership
 * (leave, kick, ban) must not bring the membership back. The write is a conditional patch, so a removed row stays
 * removed, the community does not reappear in the user's guild list, and no GUILD_MEMBER_UPDATE goes out.
 */
describe('Cosmetics writes racing a member removal', () => {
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
		worker = new SyncTaskWorkerService(
			{[EVERYWHERE_TASK]: applyCosmeticsEverywhere, [CLEAR_TASK]: clearNameplateWearers},
			{deferred: true},
		);
		setInjectedWorkerService(worker);
		const owner = await account();
		const wearer = await account();
		const target = await createGuild(harness, owner.token, 'Target');
		world = {owner, wearer, target};
		const invite = await createChannelInvite(harness, owner.token, target.system_channel_id!);
		await acceptInvite(harness, wearer.token, invite.code);
		await nameplates.create(banner(INSTANCE_BANNER));
		await nameplates.create(banner(OTHER_INSTANCE_BANNER));
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	function banner(nameplateId: bigint): NameplateRow {
		return {
			guild_id: INSTANCE_SCOPE,
			nameplate_id: nameplateId,
			name: 'Aurora',
			hash: '1f2e3d4c',
			animated: false,
			size_bytes: 1000,
			creator_id: BigInt(world?.owner.userId ?? 1),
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

	const removals: Array<[string, () => Promise<void>]> = [
		['leave', async () => leaveGuild(harness, world.wearer.token, world.target.id)],
		[
			'kick',
			async () => {
				await createBuilder(harness, world.owner.token)
					.delete(`/guilds/${world.target.id}/members/${world.wearer.userId}`)
					.expect(HTTP_STATUS.NO_CONTENT)
					.execute();
			},
		],
		[
			'ban',
			async () => {
				await createBuilder(harness, world.owner.token)
					.put(`/guilds/${world.target.id}/bans/${world.wearer.userId}`)
					.body({})
					.expect(HTTP_STATUS.NO_CONTENT)
					.execute();
			},
		],
	];

	/** The jobs also race the deletion of the community they write to. */
	const jobRemovals: Array<[string, () => Promise<void>]> = [
		...removals,
		[
			'guild_deletion',
			async () => {
				await createTestGuildStack().guildService.data.operations.purgeGuild(guildId(), 'purge');
			},
		],
	];

	const guildId = () => createGuildID(BigInt(world.target.id));
	const userId = () => createUserID(BigInt(world.wearer.userId));

	/** Runs `remove` once, right after the wear has read the member row and indexed the new banner. */
	function removeWhenIndexed(remove: () => Promise<void>): {fired: () => boolean} {
		const addWearer = NameplateRepository.prototype.addWearer;
		let fired = false;
		vi.spyOn(NameplateRepository.prototype, 'addWearer').mockImplementation(async function (
			this: NameplateRepository,
			nameplateId: bigint,
			guild: bigint,
			user: bigint,
		) {
			await addWearer.call(this, nameplateId, guild, user);
			if (!fired && guild === guildId() && user === userId()) {
				fired = true;
				await remove();
			}
		});
		return {fired: () => fired};
	}

	/** Runs `remove` once, right after a clearing job has read the member row under the member write lock. */
	function removeAfterLockedRead(remove: () => Promise<void>): {arm: () => void; fired: () => boolean} {
		const getMember = GuildRepository.prototype.getMember;
		let armed = false;
		let fired = false;
		vi.spyOn(GuildRepository.prototype, 'getMember').mockImplementation(async function (
			this: GuildRepository,
			guild,
			user,
		): Promise<GuildMember | null> {
			const result = await getMember.call(this, guild, user);
			if (armed && !fired && guild === guildId() && user === userId()) {
				fired = true;
				armed = false;
				await remove();
			}
			return result;
		});
		return {arm: () => (armed = true), fired: () => fired};
	}

	function memberUpdatesForWearer(dispatchGuild: ReturnType<typeof vi.spyOn>): Array<string> {
		return (dispatchGuild.mock.calls as Array<[{guildId: bigint; event: string; data: {user?: {id: string}}}]>)
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE' && params.data.user?.id === world.wearer.userId)
			.map((params) => params.guildId.toString());
	}

	async function expectMembershipGone(dispatchGuild: ReturnType<typeof vi.spyOn>) {
		expect(await guilds.getMember(guildId(), userId())).toBeNull();
		const guildIds = (await getUserRepository().getUserGuildIds(userId())).map((id) => id.toString());
		expect(guildIds).not.toContain(world.target.id);
		expect(memberUpdatesForWearer(dispatchGuild)).toEqual([]);
		for (const id of [INSTANCE_BANNER, OTHER_INSTANCE_BANNER]) {
			const wearers = await nameplates.listWearersInGuild(id, guildId());
			expect(wearers.map((row) => row.user_id.toString())).not.toContain(world.wearer.userId);
		}
	}

	test.each(removals)('a_wear_racing_a_%s_does_not_bring_the_membership_back', async (_label, remove) => {
		const race = removeWhenIndexed(remove);
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await createBuilder(harness, world.wearer.token)
			.put(`/guilds/${world.target.id}/members/@me/cosmetics`)
			.body({nameplate_id: INSTANCE_BANNER.toString()})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_MEMBER)
			.execute();
		expect(race.fired()).toBe(true);
		await expectMembershipGone(dispatchGuild);
	});

	test.each(jobRemovals)('an_everywhere_job_racing_a_%s_does_not_bring_the_membership_back', async (_label, remove) => {
		await createBuilder(harness, world.wearer.token)
			.put('/users/@me/cosmetics/everywhere')
			.body({nameplate_id: INSTANCE_BANNER.toString()})
			.expect(202)
			.execute();
		const race = removeWhenIndexed(remove);
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		const result = await worker.drain({maxJobs: 1});
		expect(result.failed).toBe(0);
		expect(race.fired()).toBe(true);
		await expectMembershipGone(dispatchGuild);
	});

	test.each(jobRemovals)('a_clearing_job_racing_a_%s_does_not_bring_the_membership_back', async (_label, remove) => {
		await createBuilder(harness, world.wearer.token)
			.put(`/guilds/${world.target.id}/members/@me/cosmetics`)
			.body({nameplate_id: INSTANCE_BANNER.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		await createBuilder(harness, world.owner.token)
			.put(`/guilds/${world.target.id}/nameplate-blocklist`)
			.body({nameplate_ids: [INSTANCE_BANNER.toString()]})
			.expect(HTTP_STATUS.OK)
			.execute();
		const race = removeAfterLockedRead(remove);
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		race.arm();
		const result = await worker.drain({maxJobs: 1});
		expect(result.failed).toBe(0);
		expect(race.fired()).toBe(true);
		await expectMembershipGone(dispatchGuild);
	});
});
