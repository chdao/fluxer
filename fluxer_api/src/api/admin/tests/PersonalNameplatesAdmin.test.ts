// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Instance admin and personal name banners (personal banners spec 5.7 "Admin", 6.1): the clear field
 * `personal_nameplate` (the user's own delete, for every slot, under the usual basis and audit), the admin user
 * response's `personal_nameplates`, and the trait `no_personal_nameplates` beside the removal.
 * Pictures are generated with `sharp`; storage is `MockStorageService`; nothing leaves the process.
 */

import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {CLEAR_BATCH_SIZE, CLEAR_NAMEPLATE_WEARERS_TASK} from '@app/api/cosmetics/CosmeticsCleanup';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateImageService} from '@app/api/cosmetics/NameplateImageService';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {PERSONAL_JOBS_KEY, PERSONAL_RETIRED_KEY} from '@app/api/cosmetics/PersonalRetirement';
import {
	createStaff,
	decisionBody,
	getDecision,
	INTERNAL_NOTE,
	listDecisions,
} from '@app/api/enforcement/tests/EnforcementTestUtils';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getAdminRepository} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {NAMEPLATE_HEIGHT, NAMEPLATE_WIDTH, PERSONAL_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import type {UserAdminResponse} from '@fluxer/schema/src/domains/admin/AdminUserSchemas';
import type {PersonalNameplateResponse} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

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

function keyOf(banner: {id: string; asset: string}): string {
	return `nameplates/${banner.id}/${banner.asset.replace(/^a_/, '')}`;
}

describe('Personal banners: instance admin', () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let staff: TestAccount;
	let owner: TestAccount;
	let user: TestAccount;
	let guilds: Array<GuildResponse>;
	let restoreLimits: (() => Promise<void>) | null = null;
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
		staff = await createStaff(harness);
		owner = await account();
		user = await account();
		guilds = [];
		for (let index = 0; index < 2; index++) {
			const guild = await createGuild(harness, owner.token, `Banner Club ${index}`);
			const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
			await acceptInvite(harness, user.token, invite.code);
			guilds.push(guild);
		}
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await restoreLimits?.();
		restoreLimits = null;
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

	function upload(image: string, member = user) {
		return createBuilder<PersonalNameplateResponse>(harness, member.token).post('/users/@me/nameplates').body({image});
	}

	async function wear(guild: GuildResponse, id: string): Promise<void> {
		await createBuilder(harness, user.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body({personal_nameplate_id: id})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	function clearFields(admin: TestAccount, fields: Array<string>, basis: Record<string, unknown>) {
		return createBuilder<{user: UserAdminResponse}>(harness, admin.token)
			.delete(`/admin/users/${user.userId}/profile-fields`)
			.header('X-Audit-Log-Reason', INTERNAL_NOTE)
			.body({fields, basis});
	}

	async function adminUser(): Promise<UserAdminResponse> {
		const {users} = await createBuilder<{users: Array<UserAdminResponse>}>(harness, staff.token)
			.get(`/admin/users/${user.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		return users[0]!;
	}

	async function setTraits(traits: Array<string>): Promise<void> {
		await createBuilder(harness, staff.token)
			.put(`/admin/users/${user.userId}/traits`)
			.body({traits})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function drain(): Promise<void> {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	async function sortedSet(key: string): Promise<Array<string>> {
		return harness.kvProvider.zrangebyscore(key, '-inf', '+inf');
	}

	function personalJobs() {
		return worker.recorded
			.filter((job) => job.taskType === CLEAR_NAMEPLATE_WEARERS_TASK)
			.map((job) => job.payload)
			.filter((payload) => String(payload.kind).startsWith('personal_'));
	}

	async function auditLogIds(): Promise<Set<bigint>> {
		return new Set((await getAdminRepository().listAllAuditLogsPaginated(100000)).map((log) => log.logId));
	}

	async function auditLogsSince(before: Set<bigint>) {
		return (await getAdminRepository().listAllAuditLogsPaginated(100000))
			.filter((log) => !before.has(log.logId))
			.map((log) => ({
				action: log.action,
				targetId: log.targetId.toString(),
				metadata: Object.fromEntries(log.metadata),
			}));
	}

	async function twoBanners(): Promise<[PersonalNameplateResponse, PersonalNameplateResponse]> {
		restoreLimits = await setLimitOverride(harness, {max_personal_nameplates: 2});
		const first = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const second = await upload(await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		return [first, second];
	}

	const userId = () => createUserID(BigInt(user.userId));

	test('clear_fields_personal_nameplate_needs_user_update_profile', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const lookupOnly = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
		]);
		await clearFields(lookupOnly, ['personal_nameplate'], {type: 'housekeeping'})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_ACL)
			.execute();
		expect(await personal.getSlot(userId(), banner.slot)).toMatchObject({state: 'active'});
		expect(personalJobs()).toEqual([]);

		const profileOnly = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_UPDATE_PROFILE,
		]);
		await clearFields(profileOnly, ['personal_nameplate'], {type: 'housekeeping'}).expect(HTTP_STATUS.OK).execute();
		expect(await personal.getSlot(userId(), banner.slot)).toMatchObject({state: 'deleting'});
	});

	test('clear_fields_removes_every_slot_and_clears_wearers', async () => {
		await createBuilder(harness, user.token)
			.patch('/users/@me')
			.body({bio: 'still here'})
			.expect(HTTP_STATUS.OK)
			.execute();
		const [first, second] = await twoBanners();
		await wear(guilds[0]!, first.id);
		await wear(guilds[1]!, second.id);
		const deleteMedia = vi.spyOn(NameplateImageService.prototype, 'deleteMedia');
		const deleteObject = vi.spyOn(harness.storageService, 'deleteObject');

		const {user: answered} = await clearFields(staff, ['personal_nameplate'], {type: 'housekeeping'})
			.expect(HTTP_STATUS.OK)
			.execute();
		// The slots are being deleted: the answer lists none, and the other fields are untouched.
		expect(answered.personal_nameplates).toEqual([]);
		expect(answered.bio).toBe('still here');
		expect(personalJobs()).toEqual([
			{kind: 'personal_deleted', nameplateId: first.id, ledgerAt: expect.stringMatching(/^\d+$/)},
			{kind: 'personal_deleted', nameplateId: second.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
		await drain();

		for (const guild of guilds) {
			const member = await guildRepository.getMember(createGuildID(BigInt(guild.id)), userId());
			expect(member!.personalNameplateId).toBeNull();
		}
		for (const banner of [first, second]) {
			expect(await nameplates.listWearers(BigInt(banner.id), undefined, CLEAR_BATCH_SIZE)).toEqual([]);
			expect(await personal.getSlot(userId(), banner.slot)).toMatchObject({
				nameplate_id: BigInt(banner.id),
				state: 'empty',
				hash: null,
			});
			// The id is kept, so a community's block of it still holds after a re-upload.
			expect(await nameplates.getById(BigInt(banner.id))).toMatchObject({
				guild_id: PERSONAL_SCOPE,
				owner_id: BigInt(user.userId),
				available: false,
			});
		}
		expect((await sortedSet(PERSONAL_RETIRED_KEY)).sort()).toEqual([keyOf(first), keyOf(second)].sort());
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([]);
		// Retired, not deleted: only the checked cron deletes a personal picture (lesson a).
		expect(deleteMedia).not.toHaveBeenCalled();
		expect(deleteObject).not.toHaveBeenCalled();
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, keyOf(first))).toBe(true);

		// The same ids come back on a re-upload.
		const again = await upload(await still(GREEN))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(again).toMatchObject({id: first.id, slot: 0});
	});

	test('clear_fields_with_enforcement_basis_records_the_decision', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const before = await auditLogIds();
		await clearFields(staff, ['personal_nameplate', 'bio'], {
			type: 'enforcement',
			decision: decisionBody({statement: undefined}),
		})
			.expect(HTTP_STATUS.OK)
			.execute();
		const [summary] = await listDecisions(harness, staff, user.userId);
		const decision = await getDecision(harness, staff, summary!.decision_id);
		expect(decision).toMatchObject({kind: 'profile_reset', profile_fields: ['bio', 'personal_nameplate']});
		// Only fields that had a value are evidence: the bio was empty.
		expect(decision.profile_values).toEqual({personal_nameplate: banner.asset});
		expect(decision.notice_text).toContain('personal name banner');
		const logs = await auditLogsSince(before);
		expect(logs.filter((log) => log.action === 'clear_fields')).toEqual([
			{
				action: 'clear_fields',
				targetId: user.userId,
				metadata: expect.objectContaining({fields: 'personal_nameplate,bio', basis: 'enforcement'}),
			},
		]);
		expect(personalJobs()).toEqual([
			{kind: 'personal_deleted', nameplateId: banner.id, ledgerAt: expect.stringMatching(/^\d+$/)},
		]);
	});

	test('admin_user_response_lists_personal_nameplates', async () => {
		const [first, second] = await twoBanners();
		expect((await adminUser()).personal_nameplates).toEqual([
			{id: first.id, asset: first.asset, animated: false, slot: 0},
			{id: second.id, asset: second.asset, animated: false, slot: 1},
		]);
	});

	test('empty_slots_are_left_out', async () => {
		const [first, second] = await twoBanners();
		await createBuilder(harness, user.token)
			.delete(`/users/@me/nameplates/${first.slot}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		// Deleting: left out.
		expect((await adminUser()).personal_nameplates).toEqual([
			{id: second.id, asset: second.asset, animated: false, slot: 1},
		]);
		await drain();
		// Empty: left out.
		expect((await adminUser()).personal_nameplates).toEqual([
			{id: second.id, asset: second.asset, animated: false, slot: 1},
		]);
		const fresh = await account();
		const {users} = await createBuilder<{users: Array<UserAdminResponse>}>(harness, staff.token)
			.get(`/admin/users/${fresh.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(users[0]!.personal_nameplates).toEqual([]);
	});

	test('trait_then_removal_stops_the_user', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		await wear(guilds[0]!, banner.id);
		await setTraits([UserTraits.NO_PERSONAL_NAMEPLATES]);
		await clearFields(staff, ['personal_nameplate'], {type: 'housekeeping'}).expect(HTTP_STATUS.OK).execute();
		await drain();
		expect(await personal.getSlot(userId(), banner.slot)).toMatchObject({state: 'empty'});
		await upload(await still(BLUE))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();

		await setTraits([]);
		const again = await upload(await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(again).toMatchObject({id: banner.id, slot: 0});
	});
});
