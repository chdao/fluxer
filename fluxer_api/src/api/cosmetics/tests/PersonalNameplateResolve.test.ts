// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {clearMemberCosmeticsCacheForTesting, resolveMemberCosmetics} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting, forgetPersonalById} from '@app/api/cosmetics/PersonalNameplateCache';
import type {NameplateByIdRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildMemberRow} from '@app/api/database/types/GuildTypes';
import {mapGuildMemberToResponse} from '@app/api/guild/GuildModel';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {Logger} from '@app/api/Logger';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import {GuildMember} from '@app/api/models/GuildMember';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {UserRepository} from '@app/api/user/repositories/UserRepository';
import {INSTANCE_SCOPE, NAMEPLATE_FLAGS, PERSONAL_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import {GuildMemberResponse as GuildMemberResponseSchema} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import {
	type GuildResponse,
	GuildResponse as GuildResponseSchema,
} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import type {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/personal_nameplates');
const INSTANCE_NAMEPLATE_ID = 1420000000000000501n;
const PERSONAL_ID = 1445000000000000101n;
const OTHER_PERSONAL_ID = 1445000000000000102n;
const COMMUNITY_NAMEPLATE_ID = 1445000000000000103n;

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8')) as T;
}

interface World {
	owner: TestAccount;
	/** Wears a personal banner in the target guild. */
	wearer: TestAccount;
	/** Owns a personal banner the wearer must never be shown with. */
	other: TestAccount;
	guild: GuildResponse;
}

describe('Personal banners: what viewers receive', () => {
	let harness: ApiTestHarness;
	let world: World;
	const nameplates = new NameplateRepository();
	const guilds = new GuildRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		clearPersonalNameplateCacheForTesting();
		world = await createWorld();
		await nameplates.create(instanceNameplateRow());
		await nameplates.createPersonalById(
			personalRow({nameplate_id: PERSONAL_ID, owner_id: BigInt(world.wearer.userId)}),
		);
		await nameplates.createPersonalById(
			personalRow({nameplate_id: OTHER_PERSONAL_ID, owner_id: BigInt(world.other.userId), hash: '0badc0de'}),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	function instanceNameplateRow(overrides: Partial<NameplateRow> = {}): NameplateRow {
		return {
			guild_id: INSTANCE_SCOPE,
			nameplate_id: INSTANCE_NAMEPLATE_ID,
			name: 'Aurora',
			hash: 'a_1f2e3d4c',
			animated: true,
			size_bytes: 123_456,
			creator_id: BigInt(world.owner.userId),
			created_at: new Date('2026-11-25T12:00:00Z'),
			available: true,
			version: 1,
			...overrides,
		};
	}

	function personalRow(
		overrides: Partial<NameplateByIdRow> & Pick<NameplateByIdRow, 'nameplate_id'>,
	): NameplateByIdRow {
		return {
			guild_id: PERSONAL_SCOPE,
			owner_id: BigInt(world.wearer.userId),
			slot: 0,
			hash: 'a_5d41402a',
			animated: true,
			available: true,
			...overrides,
		};
	}

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const guild = await createGuild(harness, owner.token, 'Banner Club');
		const wearer = await account();
		const other = await account();
		for (const member of [wearer, other]) {
			const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
			await acceptInvite(harness, member.token, invite.code);
		}
		return {owner, wearer, other, guild};
	}

	const guildId = (): GuildID => createGuildID(BigInt(world.guild.id));

	/** Writes the wearer's member columns directly, as a hand-written or old row could hold them. */
	async function setMember(columns: Partial<GuildMemberRow>, userId = world.wearer.userId): Promise<GuildMember> {
		const current = await guilds.getMember(guildId(), createUserID(BigInt(userId)));
		const patched = await guilds.patchMemberIfPresent(current!.toRow(), columns);
		return patched!;
	}

	async function setGuild(patch: {nameplate_flags?: number; nameplate_blocklist?: Set<bigint> | null}) {
		const current = await guilds.findUnique(guildId());
		return guilds.upsertPartial(guildId(), patch, current!.toRow());
	}

	function wearInstanceBanner(): Partial<GuildMemberRow> {
		return {
			nameplate_id: INSTANCE_NAMEPLATE_ID,
			nameplate_hash: 'a_1f2e3d4c',
			nameplate_source_guild_id: INSTANCE_SCOPE,
		};
	}

	function getMember(userId = world.wearer.userId) {
		return createBuilder<GuildMemberResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/members/${userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function rpcCollection<T>(collection: 'members' | 'guild'): Promise<T> {
		const response = await createBuilder<{data: T}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'guild_collection', guild_id: world.guild.id, collection, limit: 100})
			.expect(HTTP_STATUS.OK)
			.execute();
		return response.data;
	}

	async function rpcMember(userId = world.wearer.userId): Promise<GuildMemberResponse | undefined> {
		const {members} = await rpcCollection<{members: Array<GuildMemberResponse>}>('members');
		return members.find((member) => member.user.id === userId);
	}

	const personal = {nameplate: {id: PERSONAL_ID.toString(), asset: 'a_5d41402a', personal: true}, name_font: null};
	const fallback = {nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: 'a_1f2e3d4c'}, name_font: null};

	/** The member's user partial, without the user cache's own read (not a cosmetics read). */
	function partials(user?: UserPartialResponse) {
		return {
			getUserPartialResponse: async (userId: bigint) =>
				user ??
				({
					id: userId.toString(),
					username: 'plain',
					discriminator: '0001',
					global_name: null,
					avatar: null,
					avatar_color: null,
					flags: 0,
				} as UserPartialResponse),
		};
	}

	/** Spies on every read the member mapper could make for cosmetics, the guild included. */
	function cosmeticsReads() {
		return [
			vi.spyOn(NameplateRepository.prototype, 'getManyById'),
			vi.spyOn(NameplateRepository.prototype, 'getById'),
			vi.spyOn(UserRepository.prototype, 'findUnique'),
			vi.spyOn(UserRepository.prototype, 'listUsers'),
			vi.spyOn(GuildRepository.prototype, 'findUnique'),
		];
	}

	test('personal_banner_is_emitted_with_current_hash_and_personal_true', async () => {
		await setMember({personal_nameplate_id: PERSONAL_ID});
		expect((await getMember()).cosmetics).toStrictEqual(personal);
		expect((await rpcMember())?.cosmetics).toStrictEqual(personal);
		// A replaced picture: the payload carries the row's hash, never a denormalised copy.
		await nameplates.setPersonalById(PERSONAL_ID, {hash: '7e57ab1e', animated: false, available: true});
		forgetPersonalById(PERSONAL_ID);
		expect((await getMember()).cosmetics).toStrictEqual({
			nameplate: {id: PERSONAL_ID.toString(), asset: '7e57ab1e', personal: true},
			name_font: null,
		});
	});

	test('hidden_community_gets_the_fallback', async () => {
		await setMember({...wearInstanceBanner(), personal_nameplate_id: PERSONAL_ID});
		expect((await getMember()).cosmetics).toStrictEqual(personal);
		await setGuild({nameplate_flags: NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES});
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
		expect((await rpcMember())?.cosmetics).toStrictEqual(fallback);
		// Other bits do not hide personal banners.
		await setGuild({nameplate_flags: NAMEPLATE_FLAGS.HIDE_EXTERNAL_NAMEPLATES | 16});
		expect((await getMember()).cosmetics).toStrictEqual(personal);
		// No fallback and no font: the key is left out.
		await setGuild({nameplate_flags: NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES});
		await setMember({nameplate_id: null, nameplate_hash: null, nameplate_source_guild_id: null});
		const hidden = await getMember();
		expect('cosmetics' in hidden).toBe(false);
		const listed = await rpcMember();
		expect(listed && 'cosmetics' in listed).toBe(false);
	});

	test('owner_mismatch_is_never_emitted', async () => {
		// A hand-written member row naming another user's personal banner.
		await setMember({...wearInstanceBanner(), personal_nameplate_id: OTHER_PERSONAL_ID});
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
		expect((await rpcMember())?.cosmetics).toStrictEqual(fallback);
		// A community banner's id in the personal column (`guild_id` is not PERSONAL_SCOPE).
		await nameplates.create(
			instanceNameplateRow({
				guild_id: BigInt(world.guild.id),
				nameplate_id: COMMUNITY_NAMEPLATE_ID,
				name: 'Club',
				hash: 'c0ffee00',
				animated: false,
			}),
		);
		await setMember({personal_nameplate_id: COMMUNITY_NAMEPLATE_ID});
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
		// The instance banner's id there too.
		await setMember({personal_nameplate_id: INSTANCE_NAMEPLATE_ID});
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
		// Nothing to fall back on: no key.
		await setMember({nameplate_id: null, nameplate_hash: null, personal_nameplate_id: OTHER_PERSONAL_ID});
		expect('cosmetics' in (await getMember())).toBe(false);
	});

	test('blocked_personal_id_is_not_emitted_even_if_still_worn', async () => {
		await setMember({...wearInstanceBanner(), personal_nameplate_id: PERSONAL_ID});
		// The block is written but its clearing job never ran (an old worker), so the member row still names it.
		await setGuild({nameplate_blocklist: new Set([PERSONAL_ID])});
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
		expect((await rpcMember())?.cosmetics).toStrictEqual(fallback);
		await setGuild({nameplate_blocklist: new Set([OTHER_PERSONAL_ID])});
		expect((await getMember()).cosmetics).toStrictEqual(personal);
	});

	test('unavailable_or_empty_slot_is_not_emitted', async () => {
		await setMember({...wearInstanceBanner(), personal_nameplate_id: PERSONAL_ID});
		// A deleting or emptied slot keeps its by-id row with `available = false` (plan Decision 4).
		await nameplates.setPersonalById(PERSONAL_ID, {hash: 'a_5d41402a', animated: true, available: false});
		forgetPersonalById(PERSONAL_ID);
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
		// An id with no row at all.
		await setMember({personal_nameplate_id: 1445000000000000999n});
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
	});

	test('slot_at_or_beyond_limit_is_not_emitted', async () => {
		await setMember({...wearInstanceBanner(), personal_nameplate_id: PERSONAL_ID});
		let restore = await setLimitOverride(harness, {max_personal_nameplates: 0});
		try {
			expect((await getMember()).cosmetics).toStrictEqual(fallback);
		} finally {
			await restore();
		}
		const second = 1445000000000000104n;
		await nameplates.createPersonalById(personalRow({nameplate_id: second, slot: 1, hash: 'a_5ec0dd00'}));
		await setMember({personal_nameplate_id: second});
		const secondBanner = {nameplate: {id: second.toString(), asset: 'a_5ec0dd00', personal: true}, name_font: null};
		// Stock limit 1: slot 1 is beyond it.
		expect((await getMember()).cosmetics).toStrictEqual(fallback);
		restore = await setLimitOverride(harness, {max_personal_nameplates: 2});
		try {
			expect((await getMember()).cosmetics).toStrictEqual(secondBanner);
			expect((await rpcMember())?.cosmetics).toStrictEqual(secondBanner);
		} finally {
			await restore();
		}
	});

	test('feature_member_cosmetics_off_emits_nothing', async () => {
		await setMember({...wearInstanceBanner(), personal_nameplate_id: PERSONAL_ID});
		const restore = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		try {
			expect('cosmetics' in (await getMember())).toBe(false);
			const listed = await rpcMember();
			expect(listed && 'cosmetics' in listed).toBe(false);
		} finally {
			await restore();
		}
	});

	test('member_without_personal_choice_costs_no_read', async () => {
		const plain = await guilds.getMember(guildId(), createUserID(BigInt(world.other.userId)));
		const withInstance = await setMember(wearInstanceBanner());
		for (const limits of [null, {max_personal_nameplates: 0}]) {
			const restore = limits ? await setLimitOverride(harness, limits) : async () => {};
			try {
				const reads = cosmeticsReads();
				const requestCache = createRequestCache();
				const plainResponse = await mapGuildMemberToResponse(plain!, partials(), requestCache);
				const instanceResponse = await mapGuildMemberToResponse(withInstance, partials(), requestCache);
				expect('cosmetics' in plainResponse).toBe(false);
				expect(instanceResponse.cosmetics).toStrictEqual(fallback);
				for (const read of reads) expect(read).not.toHaveBeenCalled();
				vi.restoreAllMocks();
			} finally {
				await restore();
			}
		}
	});

	test('three_hundred_wearers_of_three_banners_cost_three_reads', async () => {
		const owners = [world.wearer, world.other, world.owner].map((owner) => BigInt(owner.userId));
		const ids = [1445000000000000201n, 1445000000000000202n, 1445000000000000203n];
		for (const [index, id] of ids.entries()) {
			await nameplates.createPersonalById(personalRow({nameplate_id: id, owner_id: owners[index]!}));
		}
		// Three users wearing their banner in 100 communities each: a READY-sized mapping.
		const members = Array.from({length: 300}, (_, index) =>
			memberInMemory({
				guild_id: createGuildID(1446000000000000000n + BigInt(index)),
				user_id: createUserID(owners[index % 3]!),
				personal_nameplate_id: ids[index % 3]!,
			}),
		);
		const getManyById = vi.spyOn(NameplateRepository.prototype, 'getManyById');
		const guildRead = vi.spyOn(GuildRepository.prototype, 'findUnique');
		const listUsers = vi.spyOn(UserRepository.prototype, 'listUsers');
		const requestCache = createRequestCache();
		const resolved = await Promise.all(
			members.map((member) =>
				resolveMemberCosmetics(member, requestCache, {
					id: member.guildId,
					nameplateFlags: 0,
					nameplateBlocklist: new Set(),
				}),
			),
		);
		expect(resolved.every((cosmetics) => cosmetics?.nameplate?.personal === true)).toBe(true);
		expect(getManyById).toHaveBeenCalledTimes(1);
		expect(getManyById.mock.calls.flatMap(([batch]) => [...batch]).sort()).toEqual(ids);
		expect(guildRead).not.toHaveBeenCalled();
		expect(listUsers).not.toHaveBeenCalled();
		// The next request within the cache's TTL reads nothing.
		await Promise.all(members.map((member) => resolveMemberCosmetics(member, createRequestCache())));
		expect(getManyById).toHaveBeenCalledTimes(1);
	});

	test('guild_not_passed_is_read_once_per_request', async () => {
		const wearing = await setMember({personal_nameplate_id: PERSONAL_ID});
		const guildRead = vi.spyOn(GuildRepository.prototype, 'findUnique');
		const requestCache = createRequestCache();
		const resolved = await Promise.all(Array.from({length: 20}, () => resolveMemberCosmetics(wearing, requestCache)));
		expect(resolved.every((cosmetics) => cosmetics?.nameplate?.personal === true)).toBe(true);
		expect(guildRead).toHaveBeenCalledTimes(1);
		await resolveMemberCosmetics(wearing, requestCache);
		expect(guildRead).toHaveBeenCalledTimes(1);
	});

	test('limit_rule_reads_the_owner_once_per_request', async () => {
		const wearing = await setMember({personal_nameplate_id: PERSONAL_ID});
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 0}, {traits: ['banner_less']});
		try {
			// A rule could change the key for someone (it only raises here, but the view cannot know which users
			// it matches without reading them), so the owner is read: once, in one batch.
			const listUsers = vi.spyOn(UserRepository.prototype, 'listUsers');
			const requestCache = createRequestCache();
			const resolved = await Promise.all(Array.from({length: 10}, () => resolveMemberCosmetics(wearing, requestCache)));
			expect(resolved.every((cosmetics) => cosmetics?.nameplate?.personal === true)).toBe(true);
			expect(listUsers).toHaveBeenCalledTimes(1);
		} finally {
			await restore();
		}
	});

	test('personal_read_failure_falls_back_and_logs_the_id_only', async () => {
		const wearing = await setMember({...wearInstanceBanner(), personal_nameplate_id: PERSONAL_ID});
		vi.spyOn(NameplateRepository.prototype, 'getManyById').mockRejectedValueOnce(new Error('kv down'));
		// The test logger's `child()` is the logger itself, so this spies on what `Logger.warn` calls.
		const warn = vi.spyOn(Logger.child({}), 'warn');
		const response = await mapGuildMemberToResponse(wearing, partials(), createRequestCache());
		expect(response.cosmetics).toStrictEqual(fallback);
		const logged = warn.mock.calls.map(([fields]) => fields as Record<string, unknown>);
		expect(logged).toContainEqual(expect.objectContaining({nameplateId: PERSONAL_ID.toString()}));
		for (const fields of logged) {
			const text = JSON.stringify(fields, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
			if (text.includes(PERSONAL_ID.toString())) expect(text).not.toContain(world.wearer.userId);
		}
		// A guild read failure falls back too.
		vi.spyOn(GuildRepository.prototype, 'findUnique').mockRejectedValueOnce(new Error('kv down'));
		forgetPersonalById(PERSONAL_ID);
		expect((await mapGuildMemberToResponse(wearing, partials(), createRequestCache())).cosmetics).toStrictEqual(
			fallback,
		);
	});

	test('guild_response_carries_nameplate_flags', async () => {
		const read = () =>
			createBuilder<GuildResponse>(harness, world.owner.token)
				.get(`/guilds/${world.guild.id}`)
				.expect(HTTP_STATUS.OK)
				.execute();
		// Always present, 0 included: a GUILD_UPDATE is merged into the guild a gateway or client holds, so a missing
		// key would leave a cleared flag set there.
		expect((await read()).nameplate_flags).toBe(0);
		const rpcGuild = async () => (await rpcCollection<{guild: GuildResponse}>('guild')).guild;
		expect((await rpcGuild()).nameplate_flags).toBe(0);
		const expected = fixture<GuildResponse>('guild_with_nameplate_flags.json');
		await setGuild({nameplate_flags: expected.nameplate_flags});
		for (const guild of [await read(), await rpcGuild()]) {
			expect(guild.nameplate_flags).toBe(expected.nameplate_flags);
			expect(GuildResponseSchema.parse(guild).nameplate_flags).toBe(expected.nameplate_flags);
			// The fixture's shape: every key it has, the API's guild object has too.
			expect(Object.keys(guild)).toEqual(expect.arrayContaining(Object.keys(expected)));
		}
	});

	test('member_with_personal_matches_fixture', async () => {
		const expected = fixture<GuildMemberResponse>('member_with_personal.json');
		const nameplate = expected.cosmetics!.nameplate!;
		const ownerId = BigInt(expected.user.id);
		await nameplates.createPersonalById(
			personalRow({nameplate_id: BigInt(nameplate.id), owner_id: ownerId, hash: nameplate.asset}),
		);
		const member = memberInMemory({
			guild_id: createGuildID(BigInt(world.guild.id)),
			user_id: createUserID(ownerId),
			joined_at: new Date(expected.joined_at),
			personal_nameplate_id: BigInt(nameplate.id),
		});
		const response = await mapGuildMemberToResponse(member, partials(expected.user), createRequestCache(), {
			id: member.guildId,
			nameplateFlags: 0,
			nameplateBlocklist: new Set(),
		});
		expect(JSON.parse(JSON.stringify(response))).toStrictEqual(expected);
		expect(GuildMemberResponseSchema.parse(response)).toBeTruthy();
	});

	function memberInMemory(row: Partial<GuildMemberRow> & {guild_id: GuildID; user_id: UserID}): GuildMember {
		return new GuildMember({
			joined_at: new Date('2026-11-01T12:00:00.000Z'),
			nick: null,
			avatar_hash: null,
			banner_hash: null,
			bio: null,
			pronouns: null,
			accent_color: null,
			join_source_type: null,
			source_invite_code: null,
			inviter_id: null,
			deaf: false,
			mute: false,
			communication_disabled_until: null,
			role_ids: null,
			is_premium_sanitized: false,
			temporary: false,
			profile_flags: null,
			mention_flags: null,
			version: 1,
			...row,
		} as GuildMemberRow);
	}
});
