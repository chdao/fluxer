// SPDX-License-Identifier: AGPL-3.0-or-later

import {createAdminWithAcls} from '@app/api/admin/tests/AdminTestUtils';
import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {clearMemberCosmeticsCacheForTesting, resolveMemberCosmetics} from '@app/api/cosmetics/MemberCosmeticsView';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {mapGuildMemberToResponse} from '@app/api/guild/GuildModel';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {GuildMemberEventService} from '@app/api/guild/services/member/GuildMemberEventService';
import {
	acceptInvite,
	addMemberRole,
	createChannelInvite,
	createGuild,
	createRole,
} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import {getGatewayService} from '@app/api/middleware/ServiceRegistry';
import {getUserCacheService} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {UserRepository} from '@app/api/user/repositories/UserRepository';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {GuildAuditLogListResponse} from '@fluxer/schema/src/domains/guild/GuildAuditLogSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const INSTANCE_NAMEPLATE_ID = 1420000000000000501n;
const FONT_ID = 1420000000000000701n;
const SECRET_GUILD_NAME = 'Hidden Velvet Lodge';

interface World {
	owner: TestAccount;
	/** Wears things in the target guild. */
	wearer: TestAccount;
	/** A member of the target guild with no extra permission. */
	plain: TestAccount;
	/** A member of the target guild whose role grants `MANAGE_NICKNAMES`. */
	moderator: TestAccount;
	guild: GuildResponse;
}

describe('Member cosmetics', () => {
	let harness: ApiTestHarness;
	let world: World;
	const nameplates = new NameplateRepository();
	const fonts = new CosmeticFontRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearMemberCosmeticsCacheForTesting();
		world = await createWorld();
		await nameplates.create(nameplateRow({guild_id: INSTANCE_SCOPE, nameplate_id: INSTANCE_NAMEPLATE_ID}));
		await fonts.create(fontRow());
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	function nameplateRow(overrides: Partial<NameplateRow>): NameplateRow {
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

	function fontRow(overrides: Partial<CosmeticFontRow> = {}): CosmeticFontRow {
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
			...overrides,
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
		const guild = await createGuild(harness, owner.token, 'Target Guild');
		const wearer = await account();
		const plain = await account();
		const moderator = await account();
		for (const member of [wearer, plain, moderator]) {
			await join(guild, owner, member);
		}
		const role = await createRole(harness, owner.token, guild.id, {
			name: 'Moderators',
			permissions: Permissions.MANAGE_NICKNAMES.toString(),
		});
		await addMemberRole(harness, owner.token, guild.id, moderator.userId, role.id);
		return {owner, wearer, plain, moderator, guild};
	}

	/** A private community owned by `owner` with one banner, which `owner` is the only member of. */
	async function secretCommunityBanner(owner: TestAccount): Promise<{guild: GuildResponse; nameplateId: bigint}> {
		const guild = await createGuild(harness, owner.token, SECRET_GUILD_NAME);
		const nameplateId = 1420000000000000900n + BigInt(Math.floor(Math.random() * 1000));
		await nameplates.create(
			nameplateRow({
				guild_id: BigInt(guild.id),
				nameplate_id: nameplateId,
				name: 'Velvet',
				hash: '0a1b2c3d',
				animated: false,
				creator_id: BigInt(owner.userId),
			}),
		);
		return {guild, nameplateId};
	}

	function wear(token: string, body: Record<string, unknown>, guildId = world.guild.id) {
		return createBuilder<GuildMemberResponse>(harness, token)
			.put(`/guilds/${guildId}/members/@me/cosmetics`)
			.body(body);
	}

	function reset(token: string, userId: string, body: Record<string, unknown> = {}) {
		return createBuilder(harness, token).delete(`/guilds/${world.guild.id}/members/${userId}/cosmetics`).body(body);
	}

	function getMember(userId: string, token = world.owner.token) {
		return createBuilder<GuildMemberResponse>(harness, token)
			.get(`/guilds/${world.guild.id}/members/${userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function rpcMembers(guildId: string): Promise<Array<GuildMemberResponse>> {
		const response = await createBuilder<{data: {members: Array<GuildMemberResponse>}}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'guild_collection', guild_id: guildId, collection: 'members', limit: 100})
			.expect(HTTP_STATUS.OK)
			.execute();
		return response.data.members;
	}

	async function auditLog(actionType: AuditLogActionType): Promise<GuildAuditLogListResponse> {
		return createBuilder<GuildAuditLogListResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${actionType}`)
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function wearerIds(nameplateId: bigint): Promise<Array<string>> {
		return (await nameplates.listWearers(nameplateId)).map((row) => `${row.guild_id}:${row.user_id}`);
	}

	async function fontWearerIds(fontId: bigint): Promise<Array<string>> {
		return (await fonts.listWearers(fontId)).map((row) => `${row.guild_id}:${row.user_id}`);
	}

	test('member_without_cosmetics_has_no_key', async () => {
		const member = await getMember(world.wearer.userId);
		expect(member.user.id).toBe(world.wearer.userId);
		expect('cosmetics' in member).toBe(false);
		const listed = (await rpcMembers(world.guild.id)).find((item) => item.user.id === world.wearer.userId);
		expect(listed && 'cosmetics' in listed).toBe(false);
	});

	test('member_with_a_banner_has_id_and_asset_only', async () => {
		const response = await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		const expected = {nameplate: {id: INSTANCE_NAMEPLATE_ID.toString(), asset: 'a_1f2e3d4c'}, name_font: null};
		expect(response.cosmetics).toStrictEqual(expected);
		expect((await getMember(world.wearer.userId)).cosmetics).toStrictEqual(expected);
		expect(await wearerIds(INSTANCE_NAMEPLATE_ID)).toEqual([`${world.guild.id}:${world.wearer.userId}`]);
		const stored = await new GuildRepository().getMember(
			createGuildID(BigInt(world.guild.id)),
			createUserID(BigInt(world.wearer.userId)),
		);
		expect(stored?.nameplateSourceGuildId).toBe(INSTANCE_SCOPE);
		expect(stored?.nameplateHash).toBe('a_1f2e3d4c');
	});

	test('member_with_a_font_has_id_asset_format_family', async () => {
		const response = await wear(world.wearer.token, {name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(response.cosmetics).toStrictEqual({
			nameplate: null,
			name_font: {id: FONT_ID.toString(), asset: '9a8b7c6d', format: 'ttf', family: 'Cosmetics Sans'},
		});
		expect(await fontWearerIds(FONT_ID)).toEqual([`${world.guild.id}:${world.wearer.userId}`]);
	});

	test('no_payload_names_the_source_guild', async () => {
		const {guild: source, nameplateId} = await secretCommunityBanner(world.wearer);
		const secrets = [source.id, SECRET_GUILD_NAME];
		const expectClean = (label: string, payload: unknown) => {
			const serialised = JSON.stringify(payload);
			expect(serialised, label).toContain(nameplateId.toString());
			for (const secret of secrets) expect(serialised, label).not.toContain(secret);
		};
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');

		const put = await wear(world.wearer.token, {nameplate_id: nameplateId.toString(), name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(put.cosmetics?.nameplate).toStrictEqual({id: nameplateId.toString(), asset: '0a1b2c3d'});
		expectClean('PUT response', put);

		const updates = dispatchGuild.mock.calls
			.map(([params]) => params)
			.filter((params) => params.event === 'GUILD_MEMBER_UPDATE');
		expect(updates).toHaveLength(1);
		expect(updates[0]!.guildId.toString()).toBe(world.guild.id);
		expectClean('GUILD_MEMBER_UPDATE', updates[0]!.data);

		const listed = (await rpcMembers(world.guild.id)).find((item) => item.user.id === world.wearer.userId);
		expectClean('READY and member list (RPC members)', listed);
		expectClean('GET member', await getMember(world.wearer.userId, world.plain.token));

		const stored = await new GuildRepository().getMember(
			createGuildID(BigInt(world.guild.id)),
			createUserID(BigInt(world.wearer.userId)),
		);
		expect(stored?.nameplateSourceGuildId).toBe(BigInt(source.id));
		dispatchGuild.mockClear();
		await new GuildMemberEventService(getGatewayService(), getUserCacheService()).dispatchGuildMemberAdd({
			member: stored!,
			requestCache: createRequestCache(),
		});
		const adds = dispatchGuild.mock.calls.map(([params]) => params).filter((p) => p.event === 'GUILD_MEMBER_ADD');
		expect(adds).toHaveLength(1);
		expectClean('GUILD_MEMBER_ADD', adds[0]!.data);
	});

	test('omitted_field_is_unchanged_null_clears', async () => {
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();

		const unchanged = await wear(world.wearer.token, {}).expect(HTTP_STATUS.OK).execute();
		expect(unchanged.cosmetics?.nameplate?.id).toBe(INSTANCE_NAMEPLATE_ID.toString());
		expect(unchanged.cosmetics?.name_font?.id).toBe(FONT_ID.toString());

		const noBanner = await wear(world.wearer.token, {nameplate_id: null}).expect(HTTP_STATUS.OK).execute();
		expect(noBanner.cosmetics?.nameplate).toBeNull();
		expect(noBanner.cosmetics?.name_font?.id).toBe(FONT_ID.toString());
		expect(await wearerIds(INSTANCE_NAMEPLATE_ID)).toEqual([]);
		expect(await fontWearerIds(FONT_ID)).toHaveLength(1);

		const nothing = await wear(world.wearer.token, {name_font_id: null}).expect(HTTP_STATUS.OK).execute();
		expect('cosmetics' in nothing).toBe(false);
		expect(await fontWearerIds(FONT_ID)).toEqual([]);
		expect('cosmetics' in (await getMember(world.wearer.userId))).toBe(false);
	});

	test('switching_banners_moves_the_wearer_index', async () => {
		const {nameplateId} = await secretCommunityBanner(world.wearer);
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		await wear(world.wearer.token, {nameplate_id: nameplateId.toString()}).expect(HTTP_STATUS.OK).execute();
		expect(await wearerIds(INSTANCE_NAMEPLATE_ID)).toEqual([]);
		expect(await wearerIds(nameplateId)).toEqual([`${world.guild.id}:${world.wearer.userId}`]);
	});

	test('wearing_a_community_banner_needs_source_membership', async () => {
		const {guild: source, nameplateId} = await secretCommunityBanner(world.owner);
		await wear(world.wearer.token, {nameplate_id: nameplateId.toString()})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await join(source, world.owner, world.wearer);
		const response = await wear(world.wearer.token, {nameplate_id: nameplateId.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(response.cosmetics?.nameplate?.id).toBe(nameplateId.toString());
		// Wearing in the source community itself needs nothing more.
		await wear(world.wearer.token, {nameplate_id: nameplateId.toString()}, source.id).expect(HTTP_STATUS.OK).execute();
	});

	test('non_member_wear_is_unknown_nameplate_not_forbidden', async () => {
		const {nameplateId} = await secretCommunityBanner(world.owner);
		const foreign = await wear(world.wearer.token, {nameplate_id: nameplateId.toString()})
			.expect(HTTP_STATUS.NOT_FOUND)
			.executeRaw();
		const missing = await wear(world.wearer.token, {nameplate_id: '1420000000000099999'})
			.expect(HTTP_STATUS.NOT_FOUND)
			.executeRaw();
		expect(foreign.response.status).toBe(HTTP_STATUS.NOT_FOUND);
		expect(missing.response.status).toBe(HTTP_STATUS.NOT_FOUND);
		expect(foreign.text).toBe(missing.text);
		expect(JSON.parse(foreign.text).code).toBe(APIErrorCodes.UNKNOWN_NAMEPLATE);
		expect(await wearerIds(nameplateId)).toEqual([]);
	});

	test('unavailable_banner_is_unknown_nameplate', async () => {
		await nameplates.markUnavailable(INSTANCE_SCOPE, INSTANCE_NAMEPLATE_ID);
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
	});

	test('blocked_banner_is_403_nameplate_blocked_in_guild', async () => {
		const guilds = new GuildRepository();
		const guildId = createGuildID(BigInt(world.guild.id));
		const current = await guilds.findUnique(guildId);
		await guilds.upsertPartial(guildId, {nameplate_blocklist: new Set([INSTANCE_NAMEPLATE_ID])}, current!.toRow());
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD)
			.execute();
		expect(await wearerIds(INSTANCE_NAMEPLATE_ID)).toEqual([]);
		// A font is still allowed there.
		await wear(world.wearer.token, {name_font_id: FONT_ID.toString()}).expect(HTTP_STATUS.OK).execute();
	});

	test('unknown_font_is_404', async () => {
		await wear(world.wearer.token, {name_font_id: '1420000000000088888'})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_COSMETIC_FONT)
			.execute();
		await fonts.update(FONT_ID, {available: false});
		await wear(world.wearer.token, {name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_COSMETIC_FONT)
			.execute();
		// A refused part leaves the other part unwritten too.
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_COSMETIC_FONT)
			.execute();
		expect('cosmetics' in (await getMember(world.wearer.userId))).toBe(false);
	});

	test('feature_member_cosmetics_0_refuses_and_hides', async () => {
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		const restore = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		try {
			await wear(world.plain.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
				.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
				.execute();
			await wear(world.plain.token, {name_font_id: FONT_ID.toString()})
				.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
				.execute();
			expect('cosmetics' in (await getMember(world.wearer.userId))).toBe(false);
			const listed = (await rpcMembers(world.guild.id)).find((item) => item.user.id === world.wearer.userId);
			expect(listed && 'cosmetics' in listed).toBe(false);
			// Taking things off stays possible.
			const cleared = await wear(world.wearer.token, {nameplate_id: null, name_font_id: null})
				.expect(HTTP_STATUS.OK)
				.execute();
			expect('cosmetics' in cleared).toBe(false);
		} finally {
			await restore();
		}
	});

	/** Spies on every read the member mapper could make for cosmetics. */
	function cosmeticsReads() {
		return [
			vi.spyOn(CosmeticFontRepository.prototype, 'get'),
			vi.spyOn(NameplateRepository.prototype, 'get'),
			vi.spyOn(NameplateRepository.prototype, 'getById'),
			vi.spyOn(UserRepository.prototype, 'findUnique'),
			vi.spyOn(UserRepository.prototype, 'listUsers'),
		];
	}

	/** The member's user partial, without the user cache's own read (not a cosmetics read). */
	const noUserReads = {
		getUserPartialResponse: async (userId: bigint) =>
			({
				id: userId.toString(),
				username: 'plain',
				discriminator: '0001',
				global_name: null,
				avatar: null,
				avatar_color: null,
				flags: 0,
			}) as never,
	};

	test('member_wearing_nothing_costs_no_read', async () => {
		const guilds = new GuildRepository();
		const member = await guilds.getMember(
			createGuildID(BigInt(world.guild.id)),
			createUserID(BigInt(world.plain.userId)),
		);
		for (const limits of [null, {feature_member_cosmetics: 0}]) {
			const restore = limits ? await setLimitOverride(harness, limits) : async () => {};
			try {
				const reads = cosmeticsReads();
				const response = await mapGuildMemberToResponse(member!, noUserReads, createRequestCache());
				expect('cosmetics' in response).toBe(false);
				for (const read of reads) expect(read).not.toHaveBeenCalled();
				vi.restoreAllMocks();
			} finally {
				await restore();
			}
		}
	});

	test('feature_off_rule_reads_wearers_in_one_batch_per_request', async () => {
		for (const member of [world.wearer, world.plain, world.moderator]) {
			await wear(member.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}).expect(HTTP_STATUS.OK).execute();
		}
		const guilds = new GuildRepository();
		const members = await Promise.all(
			[world.wearer, world.plain, world.moderator].map((member) =>
				guilds.getMember(createGuildID(BigInt(world.guild.id)), createUserID(BigInt(member.userId))),
			),
		);
		const restore = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		try {
			const findUnique = vi.spyOn(UserRepository.prototype, 'findUnique');
			const listUsers = vi.spyOn(UserRepository.prototype, 'listUsers');
			const requestCache = createRequestCache();
			const resolved = await Promise.all(members.map((member) => resolveMemberCosmetics(member!, requestCache)));
			expect(resolved).toEqual([null, null, null]);
			expect(findUnique).not.toHaveBeenCalled();
			expect(listUsers).toHaveBeenCalledTimes(1);
			// The same request maps them again (another guild in READY, say): no further read.
			await Promise.all(members.map((member) => resolveMemberCosmetics(member!, requestCache)));
			expect(listUsers).toHaveBeenCalledTimes(1);
		} finally {
			await restore();
		}
	});

	test('wear_needs_membership_of_the_target_guild', async () => {
		const outsider = await account();
		await wear(outsider.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD)
			.execute();
	});

	test('reset_needs_manage_nicknames', async () => {
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		await reset(world.plain.token, world.wearer.userId)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		expect((await getMember(world.wearer.userId)).cosmetics?.nameplate).not.toBeNull();

		await reset(world.moderator.token, world.wearer.userId, {nameplate: true}).expect(HTTP_STATUS.NO_CONTENT).execute();
		const afterBanner = await getMember(world.wearer.userId);
		expect(afterBanner.cosmetics?.nameplate).toBeNull();
		expect(afterBanner.cosmetics?.name_font?.id).toBe(FONT_ID.toString());
		expect(await wearerIds(INSTANCE_NAMEPLATE_ID)).toEqual([]);

		await reset(world.moderator.token, world.wearer.userId).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect('cosmetics' in (await getMember(world.wearer.userId))).toBe(false);
		expect(await fontWearerIds(FONT_ID)).toEqual([]);

		// The moderator cannot reset someone above them.
		await reset(world.moderator.token, world.owner.userId)
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
	});

	test('reset_writes_member_update_audit_with_changes', async () => {
		await wear(world.wearer.token, {nameplate_id: INSTANCE_NAMEPLATE_ID.toString(), name_font_id: FONT_ID.toString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		const dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
		await reset(world.moderator.token, world.wearer.userId).expect(HTTP_STATUS.NO_CONTENT).execute();
		const updates = dispatchGuild.mock.calls.map(([params]) => params).filter((p) => p.event === 'GUILD_MEMBER_UPDATE');
		expect(updates).toHaveLength(1);
		expect('cosmetics' in (updates[0]!.data as GuildMemberResponse)).toBe(false);

		const log = await auditLog(AuditLogActionType.MEMBER_UPDATE);
		const entries = log.audit_log_entries.filter((entry) => entry.target_id === world.wearer.userId);
		expect(entries).toHaveLength(1);
		const entry = entries[0]!;
		expect(entry.user_id).toBe(world.moderator.userId);
		const change = (key: string) => entry.changes?.find((item) => item.key === key);
		expect(change('nameplate_id')).toMatchObject({old_value: INSTANCE_NAMEPLATE_ID.toString()});
		expect(change('nameplate_id')?.new_value ?? null).toBeNull();
		expect(change('name_font_id')).toMatchObject({old_value: FONT_ID.toString()});
		expect(change('name_font_id')?.new_value ?? null).toBeNull();

		// A reset with nothing to take off writes nothing.
		await reset(world.moderator.token, world.wearer.userId).expect(HTTP_STATUS.NO_CONTENT).execute();
		const again = await auditLog(AuditLogActionType.MEMBER_UPDATE);
		expect(again.audit_log_entries.filter((item) => item.target_id === world.wearer.userId)).toHaveLength(1);
	});

	function limitedWear(body: Record<string, unknown>, member = world.wearer) {
		return wear(member.token, body).header(ENABLE_RATE_LIMITS, 'true');
	}

	async function expectSaveLimited(limit: number, member = world.wearer) {
		const {response, json} = await limitedWear({name_font_id: FONT_ID.toString()}, member)
			.expect(429)
			.executeWithResponse();
		const body = json as unknown as {code: string; retry_after: number; global: boolean};
		expect(body.code).toBe(APIErrorCodes.RATE_LIMITED);
		expect(body.global).toBe(false);
		expect(body.retry_after).toBeGreaterThan(0);
		expect(body.retry_after).toBeLessThanOrEqual(60);
		expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
		expect(response.headers.get('X-RateLimit-Limit')).toBe(String(limit));
		expect(response.headers.get('X-RateLimit-Scope')).toBe('user');
	}

	async function saveTimes(count: number, member = world.wearer) {
		for (let index = 0; index < count; index++) {
			await limitedWear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()}, member).expect(HTTP_STATUS.OK).execute();
		}
	}

	test('member_cosmetics_saves_per_minute_is_10_by_default', async () => {
		await saveTimes(10);
		await expectSaveLimited(10);
		// Nothing was written: the refused save asked for the font.
		expect((await getMember(world.wearer.userId)).cosmetics?.name_font ?? null).toBeNull();
		expect(await fontWearerIds(FONT_ID)).toEqual([]);
		// A refusal does not use the budget, and another user has a budget of their own.
		await expectSaveLimited(10);
		await saveTimes(1, world.plain);
	});

	test('raising_member_cosmetics_saves_per_minute_applies_at_once', async () => {
		await saveTimes(10);
		await expectSaveLimited(10);
		const restore = await setLimitOverride(harness, {member_cosmetics_saves_per_minute: 12});
		try {
			await saveTimes(2);
			await expectSaveLimited(12);
		} finally {
			await restore();
		}
	});

	test('a_trait_rule_for_member_cosmetics_saves_per_minute_applies_to_those_users_only', async () => {
		// A rule with a trait filter can raise a limit for those users (filtered rules never lower one).
		const restore = await setLimitOverride(harness, {member_cosmetics_saves_per_minute: 12}, {traits: ['tester']});
		try {
			const admin = await createAdminWithAcls(harness, [AdminACLs.USER_UPDATE_TRAITS]);
			await createBuilder(harness, admin.token)
				.put(`/admin/users/${world.wearer.userId}/traits`)
				.body({traits: ['tester']})
				.expect(HTTP_STATUS.OK)
				.execute();
			await saveTimes(12);
			await expectSaveLimited(12);
			await saveTimes(10, world.plain);
			await expectSaveLimited(10, world.plain);
		} finally {
			await restore();
		}
	});

	test('member_cosmetics_saves_per_minute_0_turns_saving_off', async () => {
		const restore = await setLimitOverride(harness, {member_cosmetics_saves_per_minute: 0});
		try {
			await limitedWear({nameplate_id: INSTANCE_NAMEPLATE_ID.toString()})
				.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
				.execute();
			expect(await wearerIds(INSTANCE_NAMEPLATE_ID)).toEqual([]);
		} finally {
			await restore();
		}
	});
});
