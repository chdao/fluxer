// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Personal preset banners, the server half: a personal code (`PERSONAL_PRESET_BANNER_CODES`) is worn only by the
 * users `FLUXER_PERSONAL_PRESETS` assigns it to. Anyone else's save is refused exactly as a code that does not exist;
 * a worn personal code is shown to everyone; `personal_presets` lists the requester's own codes and nobody else's.
 * Every id here is made up or a test account's.
 */

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CosmeticsDefaultRepository} from '@app/api/cosmetics/CosmeticsDefaultRepository';
import {APPLY_COSMETICS_EVERYWHERE_TASK} from '@app/api/cosmetics/CosmeticsEverywhere';
import {clearMemberCosmeticsCacheForTesting} from '@app/api/cosmetics/MemberCosmeticsView';
import {clearPersonalNameplateCacheForTesting} from '@app/api/cosmetics/PersonalNameplateCache';
import {
	PERSONAL_PRESETS_ENV,
	parsePersonalPresets,
	personalPresetOwners,
	personalPresetsOf,
	resetPersonalPresetsForTesting,
	userMayChoosePreset,
} from '@app/api/cosmetics/PersonalPresets';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getCosmeticsService} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import applyCosmeticsEverywhere from '@app/api/worker/tasks/ApplyCosmeticsEverywhere';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {PRESET_BANNER_CODES} from '@fluxer/constants/src/CosmeticsConstants';
import type {
	CosmeticsCatalogueResponse,
	CosmeticsEverywhereResponse,
	MyGuildCosmeticsResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

/** Made-up snowflakes, for the parser alone. */
const ID_A = 1300000000000000001n;
const ID_B = 1300000000000000002n;
const ID_C = 1300000000000000003n;

function setOwners(raw: string | undefined): void {
	if (raw === undefined) delete process.env[PERSONAL_PRESETS_ENV];
	else process.env[PERSONAL_PRESETS_ENV] = raw;
	resetPersonalPresetsForTesting();
}

describe('FLUXER_PERSONAL_PRESETS', () => {
	test('parses_codes_and_ids', () => {
		const {owners, ignored} = parsePersonalPresets(`spacecity:${ID_A},${ID_B}`);
		expect(ignored).toBe(0);
		expect([...owners.keys()]).toEqual(['spacecity']);
		expect([...owners.get('spacecity')!]).toEqual([ID_A, ID_B]);
	});

	test('tolerates_spaces_empty_parts_and_repeats', () => {
		const {owners, ignored} = parsePersonalPresets(` spacecity : ${ID_A} , ;; spacecity:${ID_C},${ID_A}; `);
		expect(ignored).toBe(0);
		expect([...owners.get('spacecity')!].sort()).toEqual([ID_A, ID_C].sort());
	});

	test('leaves_out_invalid_entries_and_counts_them', () => {
		const {owners, ignored} = parsePersonalPresets(
			`ocean:${ID_A};nope:${ID_B};spacecity;spacecity:abc,-1,0,${ID_C},99999999999999999999;SPACECITY:${ID_A}`,
		);
		// ocean is shared, nope is no code, the bare code has no colon, abc, -1, 0, 2^64 and up are not snowflakes,
		// and codes are case sensitive.
		expect(ignored).toBe(8);
		expect([...owners.keys()]).toEqual(['spacecity']);
		expect([...owners.get('spacecity')!]).toEqual([ID_C]);
	});

	test('unset_empty_and_garbage_own_nothing', () => {
		for (const raw of [undefined, '', '   ', 'garbage', ':::', 'spacecity:', `spacecity:x${ID_A}`]) {
			expect(parsePersonalPresets(raw).owners.size, String(raw)).toBe(0);
		}
	});

	test('the_process_reads_it_once_and_warns_without_ids', () => {
		const logs = new PersonalLogAudit();
		logs.install();
		try {
			setOwners(`spacecity:${ID_A},bogus;nope:${ID_B}`);
			expect(personalPresetsOf(ID_A)).toEqual(['spacecity']);
			expect(personalPresetsOf(ID_B)).toEqual([]);
			expect(userMayChoosePreset(ID_A, 'spacecity')).toBe(true);
			expect(userMayChoosePreset(ID_B, 'spacecity')).toBe(false);
			// Shared codes are anyone's.
			for (const code of PRESET_BANNER_CODES) expect(userMayChoosePreset(ID_B, code), code).toBe(true);
			// Read once: a change to the environment is not seen until the process starts again.
			const first = personalPresetOwners();
			process.env[PERSONAL_PRESETS_ENV] = `spacecity:${ID_B}`;
			expect(personalPresetOwners()).toBe(first);
			const warnings = logs.entries.filter((entry) => entry.level === 'warn');
			expect(warnings).toHaveLength(1);
			const text = `${warnings[0]!.message} ${JSON.stringify(warnings[0]!.fields)}`;
			for (const id of [ID_A, ID_B]) expect(text).not.toContain(id.toString());
			expect(text).not.toContain('bogus');
		} finally {
			setOwners(undefined);
			vi.restoreAllMocks();
		}
	});
});

interface World {
	host: TestAccount;
	/** The owner of `spacecity` (when the test assigns it). */
	owner: TestAccount;
	/** Anyone else: a member of the same communities. */
	other: TestAccount;
	guilds: Array<GuildResponse>;
	/** A community neither has joined yet. */
	later: GuildResponse;
}

interface ErrorBody {
	code: string;
	errors?: Array<{path: string; code: string}>;
}

describe('Personal preset banners', () => {
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const guildRepository = new GuildRepository();
	const defaults = new CosmeticsDefaultRepository();
	const previousEnv = process.env[PERSONAL_PRESETS_ENV];

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		clearPersonalNameplateCacheForTesting();
		worker = new SyncTaskWorkerService({[APPLY_COSMETICS_EVERYWHERE_TASK]: applyCosmeticsEverywhere}, {deferred: true});
		setInjectedWorkerService(worker);
		world = await createWorld();
		setOwners(`spacecity:${world.owner.userId}`);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		setOwners(previousEnv);
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	async function join(guild: GuildResponse, member: TestAccount) {
		const invite = await createChannelInvite(harness, world.host.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
	}

	async function createWorld(): Promise<World> {
		const host = await account();
		const owner = await account();
		const other = await account();
		const guilds: Array<GuildResponse> = [];
		const later = await createGuild(harness, host.token, 'Later Place');
		world = {host, owner, other, guilds, later};
		for (let index = 1; index <= 2; index++) {
			const guild = await createGuild(harness, host.token, `Space Place ${index}`);
			for (const member of [owner, other]) await join(guild, member);
			guilds.push(guild);
		}
		return world;
	}

	function wear(member: TestAccount, body: Record<string, unknown>, guild = world.guilds[0]!) {
		return createBuilder<GuildMemberResponse>(harness, member.token)
			.put(`/guilds/${guild.id}/members/@me/cosmetics`)
			.body(body);
	}

	function everywhere(member: TestAccount, body: Record<string, unknown>) {
		return createBuilder<CosmeticsEverywhereResponse>(harness, member.token)
			.put('/users/@me/cosmetics/everywhere')
			.body(body);
	}

	function myCosmetics(member: TestAccount, guild = world.guilds[0]!) {
		return createBuilder<MyGuildCosmeticsResponse>(harness, member.token)
			.get(`/guilds/${guild.id}/members/@me/cosmetics`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	function catalogue(member: TestAccount) {
		return createBuilder<CosmeticsCatalogueResponse>(harness, member.token)
			.get('/cosmetics/catalogue')
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function preset(member: TestAccount, guild = world.guilds[0]!): Promise<string | null> {
		const row = await guildRepository.getMember(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
		return row?.presetBanner ?? null;
	}

	async function memberPayload(member: TestAccount, viewer: TestAccount, guild = world.guilds[0]!) {
		clearMemberCosmeticsCacheForTesting();
		return createBuilder<GuildMemberResponse>(harness, viewer.token)
			.get(`/guilds/${guild.id}/members/${member.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	async function refusal(request: {executeRaw(): Promise<{response: Response; json: unknown}>}) {
		const {response, json} = await request.executeRaw();
		return {status: response.status, body: json as ErrorBody};
	}

	/** The answer to a code that does not exist, to compare a refused personal code with. */
	async function nonCodeAnswer(member: TestAccount, route: 'guild' | 'everywhere') {
		const body = {preset: 'nopenope'};
		const answer = await refusal(route === 'guild' ? wear(member, body) : everywhere(member, body));
		expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
		expect(answer.body.code).toBe(APIErrorCodes.INVALID_FORM_BODY);
		expect(answer.body.errors?.map((error) => error.path)).toContain('preset');
		return answer;
	}

	// Wearing.

	test('the_owner_wears_it_in_a_community_and_everyone_sees_it', async () => {
		const answer = await wear(world.owner, {preset: 'spacecity'}).expect(HTTP_STATUS.OK).execute();
		expect(answer.cosmetics?.preset).toBe('spacecity');
		expect(await preset(world.owner)).toBe('spacecity');
		// Another member's read carries it: personal codes are drawn for everyone.
		expect((await memberPayload(world.owner, world.other)).cosmetics?.preset).toBe('spacecity');
		expect((await memberPayload(world.owner, world.host)).cosmetics?.preset).toBe('spacecity');
		// The picker's read gives it back, and the owner can switch to a shared one and back, or take it off.
		expect((await myCosmetics(world.owner)).preset).toBe('spacecity');
		await wear(world.owner, {preset: 'ocean'}).expect(HTTP_STATUS.OK).execute();
		expect(await preset(world.owner)).toBe('ocean');
		await wear(world.owner, {preset: 'spacecity'}).expect(HTTP_STATUS.OK).execute();
		await wear(world.owner, {preset: null}).expect(HTTP_STATUS.OK).execute();
		expect(await preset(world.owner)).toBeNull();
	});

	test('the_owner_keeps_one_of_flag_and_preset', async () => {
		await wear(world.owner, {flag: 'CA'}).expect(HTTP_STATUS.OK).execute();
		await wear(world.owner, {preset: 'spacecity'}).expect(HTTP_STATUS.OK).execute();
		const row = await guildRepository.getMember(
			createGuildID(BigInt(world.guilds[0]!.id)),
			createUserID(BigInt(world.owner.userId)),
		);
		expect({flag: row?.flagBanner ?? null, preset: row?.presetBanner ?? null}).toEqual({
			flag: null,
			preset: 'spacecity',
		});
		await expect(
			refusal(wear(world.owner, {flag: 'CA', preset: 'spacecity'})).then((answer) => answer.status),
		).resolves.toBe(HTTP_STATUS.BAD_REQUEST);
	});

	test('anyone_else_is_refused_as_for_a_code_that_does_not_exist', async () => {
		await wear(world.other, {preset: 'gold'}).expect(HTTP_STATUS.OK).execute();
		const nonCode = await nonCodeAnswer(world.other, 'guild');
		const personal = await refusal(wear(world.other, {preset: 'spacecity'}));
		expect(personal).toEqual(nonCode);
		// Refused whole: the worn preset stays, and nothing else in the save is written.
		const withFont = await refusal(wear(world.other, {preset: 'spacecity', name_font_id: null}));
		expect(withFont).toEqual(await refusal(wear(world.other, {preset: 'nopenope', name_font_id: null})));
		expect(await preset(world.other)).toBe('gold');
		// The same on "set everywhere".
		const nonCodeEverywhere = await nonCodeAnswer(world.other, 'everywhere');
		expect(await refusal(everywhere(world.other, {preset: 'spacecity'}))).toEqual(nonCodeEverywhere);
		expect(worker.pending).toEqual([]);
		expect(await defaults.get(BigInt(world.other.userId))).toBeNull();
	});

	test('unset_or_garbage_setting_refuses_everyone', async () => {
		for (const raw of [
			undefined,
			'',
			'garbage',
			`spacecity:not-${world.owner.userId}`,
			`ocean:${world.owner.userId}`,
		]) {
			setOwners(raw);
			const nonCode = await nonCodeAnswer(world.owner, 'guild');
			expect(await refusal(wear(world.owner, {preset: 'spacecity'})), String(raw)).toEqual(nonCode);
			expect(await refusal(everywhere(world.owner, {preset: 'spacecity'})), String(raw)).toEqual(
				await nonCodeAnswer(world.owner, 'everywhere'),
			);
			expect((await myCosmetics(world.owner)).personal_presets, String(raw)).toEqual([]);
		}
		expect(await preset(world.owner)).toBeNull();
	});

	test('the_wear_check_refuses_a_personal_code_to_anyone_else', async () => {
		// The check jobs and the standing choice go through, past the request schema.
		const service = getCosmeticsService();
		const guildId = BigInt(world.guilds[0]!.id);
		expect(await service.checkWear(BigInt(world.other.userId), guildId, {preset: 'spacecity'})).toEqual({
			ok: false,
			error: 'INVALID_PRESET',
		});
		expect(await service.checkWear(BigInt(world.other.userId), guildId, {preset: 'nopenope'})).toEqual({
			ok: false,
			error: 'INVALID_PRESET',
		});
		expect(await service.checkWear(BigInt(world.owner.userId), guildId, {preset: 'spacecity'})).toEqual({
			ok: true,
			preset: 'spacecity',
		});
	});

	// Everywhere and the standing choice.

	test('the_owner_wears_it_everywhere_and_in_communities_joined_later', async () => {
		const counts = await everywhere(world.owner, {preset: 'spacecity'}).expect(202).execute();
		expect(counts.guild_count).toBe(world.guilds.length);
		await drain();
		for (const guild of world.guilds) expect(await preset(world.owner, guild), guild.name).toBe('spacecity');
		expect((await defaults.get(BigInt(world.owner.userId)))?.preset).toBe('spacecity');
		await join(world.later, world.owner);
		expect(await preset(world.owner, world.later)).toBe('spacecity');
		expect((await memberPayload(world.owner, world.host, world.later)).cosmetics?.preset).toBe('spacecity');
	});

	test('the_job_and_the_standing_choice_check_ownership_again', async () => {
		worker.clear();
		await everywhere(world.owner, {preset: 'spacecity', flag: null}).expect(202).execute();
		// Ownership taken away before the job runs: the preset is left out, the rest of the choice still applies.
		setOwners(undefined);
		await drain();
		for (const guild of world.guilds) expect(await preset(world.owner, guild), guild.name).toBeNull();
		// A standing choice naming it is not worn either in a community joined since.
		expect((await defaults.get(BigInt(world.owner.userId)))?.preset).toBe('spacecity');
		await join(world.later, world.owner);
		expect(await preset(world.owner, world.later)).toBeNull();
	});

	// What the pickers read.

	test('personal_presets_lists_only_the_requesters_own_codes', async () => {
		expect((await myCosmetics(world.owner)).personal_presets).toEqual(['spacecity']);
		expect((await catalogue(world.owner)).personal_presets).toEqual(['spacecity']);
		expect((await myCosmetics(world.other)).personal_presets).toEqual([]);
		expect((await catalogue(world.other)).personal_presets).toEqual([]);
		expect((await catalogue(world.host)).personal_presets).toEqual([]);
		// Wearing it shows the code to others on the member, never as theirs to pick.
		await wear(world.owner, {preset: 'spacecity'}).expect(HTTP_STATUS.OK).execute();
		expect((await myCosmetics(world.other)).personal_presets).toEqual([]);
		// Two owners: each sees the code, nobody sees who else owns it.
		setOwners(`spacecity:${world.owner.userId},${world.other.userId}`);
		expect((await myCosmetics(world.other)).personal_presets).toEqual(['spacecity']);
		const answer = JSON.stringify(await catalogue(world.other));
		expect(answer).not.toContain(world.owner.userId);
	});
});
