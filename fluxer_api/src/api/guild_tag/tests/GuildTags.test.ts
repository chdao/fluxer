// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Community tags (charles/fluxer-native#1530), the server half: a community sets a short tag and badge, a member wears
 * one community's tag, and every user object built for display carries it, resolved from the community's current tag.
 * Wire contract and fixtures: `packages/constants/fixtures/guild_tags/`.
 */

import {readdirSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {confirmEmailOwnership} from '@app/api/auth/EmailOwnership';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {createApiContext} from '@app/api/CreateApiContext';
import {CLEAR_NAMEPLATE_WEARERS_TASK} from '@app/api/cosmetics/CosmeticsCleanup';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import {getPngDataUrl} from '@app/api/emoji/tests/EmojiTestUtils';
import {createStaff, INTERNAL_NOTE} from '@app/api/enforcement/tests/EnforcementTestUtils';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {acceptInvite, createChannelInvite, createGuild, leaveGuild} from '@app/api/guild/tests/GuildTestUtils';
import {guildTagsAvailable} from '@app/api/guild_tag/GuildTagAvailability';
import {GUILD_TAG_JOBS_KEY, GuildTagLedger, tagEditEntry} from '@app/api/guild_tag/GuildTagLedger';
import {GuildTagRepository} from '@app/api/guild_tag/GuildTagRepository';
import {clearGuildTagCachesForTesting} from '@app/api/guild_tag/GuildTagResolver';
import {CLEAR_GUILD_TAG_WEARERS_TASK, enqueueGuildTagJob} from '@app/api/guild_tag/GuildTagService';
import {createDMChannel, ensureSessionStarted, getMessages, sendMessage} from '@app/api/message/tests/MessageTestUtils';
import {getGatewayService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {
	getAdminRepository,
	getInstanceConfigRepository,
	getRateLimitService,
	getUserRepository,
} from '@app/api/middleware/ServiceSingletons';
import {guildTagToRow} from '@app/api/models/Guild';
import {dispatchOperatorPassUserUpdate} from '@app/api/operator_pass/OperatorPassEntitlementService';
import {OperatorPassRepository} from '@app/api/operator_pass/OperatorPassRepository';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {SyncTaskWorkerService} from '@app/api/test/SyncTaskWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {removeAttestedAge} from '@app/api/user/AgeRange';
import clearGuildTagWearers from '@app/api/worker/tasks/ClearGuildTagWearers';
import clearNameplateWearers from '@app/api/worker/tasks/ClearNameplateWearers';
import {settlePersonalNameplates} from '@app/api/worker/tasks/SettlePersonalNameplates';
import {InteractionTierModes} from '@fluxer/constants/src/AccountConfigConstants';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {AttestedAgeFloors} from '@fluxer/constants/src/AgeRangeConstants';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {NAMEPLATE_FLAGS} from '@fluxer/constants/src/CosmeticsConstants';
import {GuildFeatures} from '@fluxer/constants/src/GuildConstants';
import {GUILD_TAG_CACHE_TTL_MS, GUILD_TAG_EDITS, GUILD_TAG_JOB_RETRY_MS} from '@fluxer/constants/src/GuildTagConstants';
import {UserFlags} from '@fluxer/constants/src/UserConstants';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import type {GuildAuditLogListResponse} from '@fluxer/schema/src/domains/guild/GuildAuditLogSchemas';
import type {GuildEmojiWithUserResponse} from '@fluxer/schema/src/domains/guild/GuildEmojiSchemas';
import type {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import type {
	GuildTagCardResponse,
	GuildTagResponse,
	GuildTagWearResponse,
	UserGuildTagResponse,
} from '@fluxer/schema/src/domains/guild/GuildTagSchemas';
import type {MessageResponse} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import type {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/guild_tags');
const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const HIDE_OTHER_TAGS = NAMEPLATE_FLAGS.HIDE_OTHER_TAGS;

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8')) as T;
}

interface World {
	owner: TestAccount;
	/** A member of `guild` (the tag's community) and of `other`. */
	wearer: TestAccount;
	/** A member of `other` only: sees the wearer without being in the tag's community. */
	viewer: TestAccount;
	guild: GuildResponse;
	other: GuildResponse;
	/** Owned by `owner`, with the emoji `foreignEmoji`; the wearer is not a member. */
	third: GuildResponse;
	emoji: GuildEmojiWithUserResponse;
	foreignEmoji: GuildEmojiWithUserResponse;
}

interface SessionData {
	user?: {tag?: UserGuildTagResponse | null};
	relationships?: Array<{user: UserPartialResponse}>;
	disabled_gateway_features?: Array<string>;
	enabled_gateway_features?: Array<string>;
}

interface Dispatch {
	guildId?: string;
	userId?: string;
	event: string;
	data: Record<string, unknown>;
}

describe('Community tags', () => {
	const logs = new PersonalLogAudit();
	let harness: ApiTestHarness;
	let worker: SyncTaskWorkerService;
	let world: World;
	const guilds = new GuildRepository();
	const tags = new GuildTagRepository();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		logs.install();
		await harness.reset();
		clearGuildTagCachesForTesting();
		worker = new SyncTaskWorkerService(
			{
				[CLEAR_GUILD_TAG_WEARERS_TASK]: clearGuildTagWearers,
				[CLEAR_NAMEPLATE_WEARERS_TASK]: clearNameplateWearers,
			},
			{deferred: true},
		);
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

	async function join(guild: GuildResponse, member: TestAccount, owner = world?.owner) {
		const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
	}

	async function emoji(owner: TestAccount, guild: GuildResponse, name: string) {
		return createBuilder<GuildEmojiWithUserResponse>(harness, owner.token)
			.post(`/guilds/${guild.id}/emojis`)
			.body({name, image: getPngDataUrl()})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function createWorld(): Promise<World> {
		const owner = await account();
		const wearer = await account();
		const viewer = await account();
		const guild = await createGuild(harness, owner.token, 'Cube Club');
		const other = await createGuild(harness, owner.token, 'Other Place');
		const third = await createGuild(harness, owner.token, 'Third');
		const partial: Partial<World> = {owner};
		world = partial as World;
		await join(guild, wearer, owner);
		await join(other, wearer, owner);
		await join(other, viewer, owner);
		return {
			owner,
			wearer,
			viewer,
			guild,
			other,
			third,
			emoji: await emoji(owner, guild, 'cube'),
			foreignEmoji: await emoji(owner, third, 'elsewhere'),
		};
	}

	function setTag(body: Record<string, unknown>, guild = world.guild, token = world.owner.token) {
		return createBuilder<GuildTagResponse>(harness, token).put(`/guilds/${guild.id}/tag`).body(body);
	}

	function deleteTag(guild = world.guild, token = world.owner.token) {
		return createBuilder(harness, token).delete(`/guilds/${guild.id}/tag`);
	}

	function wear(guildId: string | null, member = world.wearer) {
		return createBuilder<GuildTagWearResponse>(harness, member.token)
			.put('/users/@me/guild-tag')
			.body({guild_id: guildId});
	}

	async function resetEdits(guild = world.guild) {
		await getRateLimitService().resetLimit(`guild_tag_edits:${guild.id}`);
	}

	async function permanentInvite(guild = world.guild, body: Record<string, unknown> = {max_age: 0, max_uses: 0}) {
		return createBuilder<{code: string}>(harness, world.owner.token)
			.post(`/channels/${guild.system_channel_id}/invites`)
			.body(body)
			.execute();
	}

	/** The tag of the wearer as a fresh read of `other`'s member route (as the viewer) builds it. */
	async function memberTag(member = world.wearer, guild = world.other, token = world.viewer.token) {
		const payload = await createBuilder<GuildMemberResponse>(harness, token)
			.get(`/guilds/${guild.id}/members/${member.userId}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		return payload.user.tag;
	}

	async function expectInvalid(
		request: ReturnType<typeof setTag> | ReturnType<typeof wear>,
		path: string,
		code: string,
		label = path,
	) {
		const {response, json} = await request.executeRaw();
		expect(response.status, `${label} ${JSON.stringify(json)}`).toBe(HTTP_STATUS.BAD_REQUEST);
		const answer = json as unknown as {code: string; errors?: Array<{path: string; code: string}>};
		expect(answer.code, label).toBe(APIErrorCodes.INVALID_FORM_BODY);
		expect(answer.errors, label).toEqual(expect.arrayContaining([expect.objectContaining({path, code})]));
	}

	async function drain() {
		const result = await worker.drain();
		expect(result.failed).toBe(0);
		expect(worker.deadLetters).toEqual([]);
	}

	function spyDispatches() {
		const gateway = getGatewayService();
		const guild = vi.spyOn(gateway, 'dispatchGuild');
		const presence = vi.spyOn(gateway, 'dispatchPresence');
		// A method spied on again answers the same spy: start this view from no calls.
		guild.mockClear();
		presence.mockClear();
		return (): Array<Dispatch> => [
			...(guild.mock.calls as Array<[{guildId: bigint; event: string; data: Record<string, unknown>}]>).map(
				([call]) => ({guildId: call.guildId.toString(), event: call.event, data: call.data}),
			),
			...(presence.mock.calls as Array<[{userId: bigint; event: string; data: Record<string, unknown>}]>).map(
				([call]) => ({userId: call.userId.toString(), event: call.event, data: call.data}),
			),
		];
	}

	function tagJobs(kind?: string) {
		return worker.recorded
			.filter((job) => job.taskType === CLEAR_GUILD_TAG_WEARERS_TASK)
			.map((job) => job.payload as Record<string, unknown>)
			.filter((payload) => kind === undefined || payload.kind === kind);
	}

	async function storedWorn(member = world.wearer) {
		return (await tags.getWorn(createUserID(BigInt(member.userId))))?.guild_id.toString() ?? null;
	}

	async function indexed(guild = world.guild) {
		return (await tags.listWearers(createGuildID(BigInt(guild.id)))).map((row) => row.user_id.toString());
	}

	async function setTraits(target: TestAccount, traits: Array<string>): Promise<void> {
		const admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
		]);
		await createBuilder(harness, admin.token)
			.put(`/admin/users/${target.userId}/traits`)
			.body({traits})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function wearing() {
		await setTag({text: 'CUBE', badge: {emoji_id: world.emoji.id}})
			.expect(HTTP_STATUS.OK)
			.execute();
		await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
	}

	function expectedTag(
		text = 'CUBE',
		badge: unknown = {emoji_id: world.emoji.id, emoji_name: 'cube', animated: false},
	) {
		return {guild_id: world.guild.id, text, badge};
	}

	// Setting the community's tag.

	test('text_rule_follows_the_shared_table', async () => {
		const table = fixture<{
			accepted: Array<{input: string; text: string}>;
			refused: Array<{input: string; reason: string}>;
		}>('text_validation.json');
		for (const row of table.accepted) {
			const answer = await setTag({text: row.input}).expect(HTTP_STATUS.OK).execute();
			expect(answer.text, row.input).toBe(row.text);
			await resetEdits();
		}
		for (const row of table.refused) {
			// Past 64 code units the body schema answers first, with its own length code.
			if (row.reason === 'too_long') {
				await setTag({text: row.input}).expect(HTTP_STATUS.BAD_REQUEST).execute();
				continue;
			}
			await expectInvalid(setTag({text: row.input}), 'text', 'INVALID_FORMAT', JSON.stringify(row.input));
		}
		expect((await guilds.findUnique(createGuildID(BigInt(world.guild.id))))?.tag?.text).toBe(
			table.accepted[table.accepted.length - 1]!.text,
		);
	});

	test('set_request_and_guild_object_match_fixtures', async () => {
		const invite = await permanentInvite();
		const request = fixture<Record<string, unknown>>('set_tag_request.json');
		const answer = await setTag({...request, badge: {emoji_id: world.emoji.id}, invite_code: invite.code})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(answer).toEqual({
			...fixture<GuildTagResponse>('guild_tag.json'),
			badge: {emoji_id: world.emoji.id, emoji_name: 'cube', animated: false},
			invite_code: invite.code,
		});
		const guild = await createBuilder<GuildResponse>(harness, world.wearer.token)
			.get(`/guilds/${world.guild.id}`)
			.execute();
		expect(guild.tag).toEqual(answer);
		const unicode = fixture<Record<string, unknown>>('set_tag_unicode_request.json');
		await resetEdits();
		const second = await setTag(unicode).expect(HTTP_STATUS.OK).execute();
		expect(second).toEqual(fixture('guild_tag_unicode_badge.json'));
		const bare = await createBuilder<GuildResponse>(harness, world.owner.token)
			.get(`/guilds/${world.other.id}`)
			.execute();
		expect(bare.tag).toBeNull();
	});

	test('badge_must_be_one_of_this_communitys_emoji_or_a_unicode_emoji', async () => {
		await expectInvalid(
			setTag({text: 'CUBE', badge: {emoji_id: world.foreignEmoji.id}}),
			'badge.emoji_id',
			'CUSTOM_EMOJI_NOT_FOUND',
		);
		await expectInvalid(
			setTag({text: 'CUBE', badge: {emoji_name: 'ab'}}),
			'badge.emoji_name',
			'NOT_A_VALID_UNICODE_EMOJI',
		);
		await expectInvalid(
			setTag({text: 'CUBE', badge: {emoji_name: '\u{1F9CA}\u{1F9CA}'}}),
			'badge.emoji_name',
			'NOT_A_VALID_UNICODE_EMOJI',
		);
		await expectInvalid(
			setTag({text: 'CUBE', badge: {emoji_id: world.emoji.id, emoji_name: '\u{1F9CA}'}}),
			'badge',
			'INVALID_FORMAT',
		);
		const none = await setTag({text: 'CUBE', badge: null}).expect(HTTP_STATUS.OK).execute();
		expect(none).toEqual({text: 'CUBE', badge: null});
	});

	test('deleted_badge_emoji_leaves_the_badge_null_in_payloads', async () => {
		await wearing();
		expect(await memberTag()).toEqual(expectedTag());
		const dispatches = spyDispatches();
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.guild.id}/emojis/${world.emoji.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect(await memberTag()).toEqual(expectedTag('CUBE', null));
		const updates = dispatches().filter((dispatch) => dispatch.event === 'GUILD_TAG_UPDATE');
		expect(updates).toEqual([
			{
				guildId: world.guild.id,
				event: 'GUILD_TAG_UPDATE',
				data: {guild_id: world.guild.id, tag: {text: 'CUBE', badge: null}},
			},
		]);
		// Deleting an emoji the tag does not use changes nothing.
		const spare = await emoji(world.owner, world.guild, 'spare');
		const quiet = spyDispatches();
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.guild.id}/emojis/${spare.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect(quiet().filter((dispatch) => dispatch.event === 'GUILD_TAG_UPDATE')).toEqual([]);
	});

	test('invite_must_be_this_communitys_and_never_expire_nor_run_out', async () => {
		const expiring = await permanentInvite(world.guild, {max_age: 3600, max_uses: 0});
		const limited = await permanentInvite(world.guild, {max_age: 0, max_uses: 5});
		const elsewhere = await permanentInvite(world.other);
		for (const code of [expiring.code, limited.code, elsewhere.code, 'nosuchcode']) {
			await expectInvalid(setTag({text: 'CUBE', invite_code: code}), 'invite_code', 'INVALID_FORMAT', code);
		}
		const permanent = await permanentInvite();
		await setTag({text: 'CUBE', invite_code: permanent.code}).expect(HTTP_STATUS.OK).execute();
		// The invite deleted later: the tag loses it.
		await createBuilder(harness, world.owner.token)
			.delete(`/invites/${permanent.code}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		const guild = await createBuilder<GuildResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}`)
			.execute();
		expect(guild.tag).toEqual({text: 'CUBE', badge: null});
	});

	test('setting_and_removing_need_manage_guild', async () => {
		const {response, json} = await setTag({text: 'CUBE'}, world.guild, world.wearer.token).executeRaw();
		expect(response.status).toBe(HTTP_STATUS.FORBIDDEN);
		expect((json as unknown as {code: string}).code).toBe(APIErrorCodes.MISSING_PERMISSIONS);
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		await deleteTag(world.guild, world.wearer.token).expect(HTTP_STATUS.FORBIDDEN).execute();
		await deleteTag(world.guild, world.viewer.token).expect(HTTP_STATUS.NOT_FOUND).execute();
	});

	test('edits_and_removals_are_audited_as_guild_update', async () => {
		await setTag({text: 'CUBE', badge: {emoji_id: world.emoji.id}})
			.header('X-Audit-Log-Reason', 'tagging')
			.expect(HTTP_STATUS.OK)
			.execute();
		await setTag({text: 'CUBE', badge: {emoji_name: '\u{1F9CA}'}})
			.expect(HTTP_STATUS.OK)
			.execute();
		// The same tag again is not recorded.
		await setTag({text: 'CUBE', badge: {emoji_name: '\u{1F9CA}'}})
			.expect(HTTP_STATUS.OK)
			.execute();
		await deleteTag().expect(HTTP_STATUS.NO_CONTENT).execute();
		await deleteTag().expect(HTTP_STATUS.NO_CONTENT).execute();
		const log = await createBuilder<GuildAuditLogListResponse>(harness, world.owner.token)
			.get(`/guilds/${world.guild.id}/audit-logs?action_type=${AuditLogActionType.GUILD_UPDATE}`)
			.execute();
		const entries = log.audit_log_entries.filter((entry) =>
			entry.changes?.some((change) => change.key.startsWith('tag_')),
		);
		expect(entries).toHaveLength(3);
		const byOrder = [...entries].reverse();
		expect(byOrder[0]!.reason).toBe('tagging');
		const change = (entry: (typeof entries)[number], key: string) => entry.changes?.find((item) => item.key === key);
		expect(change(byOrder[0]!, 'tag_text')?.new_value).toBe('CUBE');
		expect(change(byOrder[0]!, 'tag_badge_emoji_id')?.new_value).toBe(world.emoji.id);
		expect(change(byOrder[0]!, 'tag_badge_emoji_name')?.new_value).toBe('cube');
		expect(change(byOrder[1]!, 'tag_text')).toBeUndefined();
		expect(change(byOrder[1]!, 'tag_badge_emoji_id')).toEqual(expect.objectContaining({old_value: world.emoji.id}));
		expect(change(byOrder[1]!, 'tag_badge_emoji_name')).toEqual(
			expect.objectContaining({old_value: 'cube', new_value: '\u{1F9CA}'}),
		);
		expect(change(byOrder[2]!, 'tag_text')).toEqual(expect.objectContaining({old_value: 'CUBE'}));
		expect(change(byOrder[2]!, 'tag_text')?.new_value ?? null).toBeNull();
	});

	test('seventh_edit_in_ten_minutes_is_rate_limited', async () => {
		expect(GUILD_TAG_EDITS).toEqual({limit: 6, windowMs: 600_000});
		for (let index = 0; index < GUILD_TAG_EDITS.limit; index++) {
			await setTag({text: `T${index}`})
				.expect(HTTP_STATUS.OK)
				.execute();
		}
		await setTag({text: 'LAST'}).expect(429).execute();
		await deleteTag().expect(429).execute();
		expect((await guilds.findUnique(createGuildID(BigInt(world.guild.id))))?.tag?.text).toBe('T5');
	});

	// Wearing.

	test('wear_request_and_response_match_fixtures', async () => {
		await setTag({text: 'CUBE', badge: {emoji_id: world.emoji.id}})
			.expect(HTTP_STATUS.OK)
			.execute();
		const worn = await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		expect(worn).toEqual({tag: expectedTag()});
		expect(Object.keys(fixture<Record<string, unknown>>('wear_response.json').tag as object).sort()).toEqual(
			Object.keys(worn.tag!).sort(),
		);
		expect(await storedWorn()).toBe(world.guild.id);
		expect(await indexed()).toEqual([world.wearer.userId]);
		const mine = await createBuilder<GuildTagWearResponse>(harness, world.wearer.token)
			.get('/users/@me/guild-tag')
			.execute();
		expect(mine).toEqual(worn);
		const cleared = await wear(null).expect(HTTP_STATUS.OK).execute();
		expect(cleared).toEqual(fixture('wear_cleared_response.json'));
		expect(await storedWorn()).toBeNull();
		expect(await indexed()).toEqual([]);
	});

	test('wear_requires_membership_and_a_tag', async () => {
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		const {response, json} = await wear(world.guild.id, world.viewer).executeRaw();
		expect(response.status).toBe(HTTP_STATUS.NOT_FOUND);
		expect((json as unknown as {code: string}).code).toBe(APIErrorCodes.UNKNOWN_GUILD);
		await wear('1530000000000009999').expect(HTTP_STATUS.NOT_FOUND).execute();
		await expectInvalid(wear(world.other.id), 'guild_id', 'INVALID_FORMAT');
		expect(await storedWorn()).toBeNull();
	});

	test('one_worn_tag_at_a_time', async () => {
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		await setTag({text: 'OTHR'}, world.other).expect(HTTP_STATUS.OK).execute();
		await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		const switched = await wear(world.other.id).expect(HTTP_STATUS.OK).execute();
		expect(switched.tag?.guild_id).toBe(world.other.id);
		expect(await storedWorn()).toBe(world.other.id);
		expect(await indexed(world.guild)).toEqual([]);
		expect(await indexed(world.other)).toEqual([world.wearer.userId]);
	});

	test('limit_off_and_trait_refuse_putting_on_but_not_taking_off', async () => {
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		const restore = await setLimitOverride(harness, {feature_guild_tags: 0});
		try {
			const {response, json} = await wear(world.guild.id, world.owner).executeRaw();
			expect(response.status).toBe(HTTP_STATUS.FORBIDDEN);
			expect((json as unknown as {code: string}).code).toBe(APIErrorCodes.MISSING_PERMISSIONS);
			await wear(null).expect(HTTP_STATUS.OK).execute();
		} finally {
			await restore();
		}
		await setTraits(world.wearer, [UserTraits.NO_GUILD_TAG]);
		await wear(world.guild.id).expect(HTTP_STATUS.FORBIDDEN).execute();
		await wear(null).expect(HTTP_STATUS.OK).execute();
		expect(await storedWorn()).toBeNull();
	});

	test('wear_route_is_rate_limited', async () => {
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		for (let index = 0; index < 10; index++) {
			await wear(index % 2 === 0 ? world.guild.id : null)
				.header(ENABLE_RATE_LIMITS, 'true')
				.expect(HTTP_STATUS.OK)
				.execute();
		}
		await wear(world.guild.id).header(ENABLE_RATE_LIMITS, 'true').expect(429).execute();
	});

	test('wearing_sends_user_update_and_a_member_update_in_each_community', async () => {
		await setTag({text: 'CUBE', badge: {emoji_id: world.emoji.id}})
			.expect(HTTP_STATUS.OK)
			.execute();
		const dispatches = spyDispatches();
		await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		const sent = dispatches();
		const userUpdates = sent.filter((dispatch) => dispatch.event === 'USER_UPDATE');
		expect(userUpdates).toHaveLength(1);
		expect(userUpdates[0]!.userId).toBe(world.wearer.userId);
		expect(userUpdates[0]!.data.tag).toEqual(expectedTag());
		const memberUpdates = sent.filter((dispatch) => dispatch.event === 'GUILD_MEMBER_UPDATE');
		expect(memberUpdates.map((dispatch) => dispatch.guildId).sort()).toEqual([world.guild.id, world.other.id].sort());
		for (const update of memberUpdates) {
			expect((update.data as unknown as GuildMemberResponse).user.tag).toEqual(expectedTag());
		}
		// The same choice again sends nothing.
		const again = spyDispatches();
		await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		expect(again().filter((dispatch) => dispatch.event === 'USER_UPDATE')).toEqual([]);
	});

	// Every serialisation path that carries the tag.

	test('member_payload_carries_the_tag_and_matches_the_fixture', async () => {
		await wearing();
		const payload = await createBuilder<GuildMemberResponse>(harness, world.viewer.token)
			.get(`/guilds/${world.other.id}/members/${world.wearer.userId}`)
			.execute();
		expect(payload.user.tag).toEqual(expectedTag());
		expect(Object.keys(payload.user.tag!).sort()).toEqual(
			Object.keys(fixture<GuildMemberResponse>('member_with_tag.json').user.tag!).sort(),
		);
		// A member who wears none has no tag key. (The member list route answers the gateway's copies, which keep the
		// key: fluxer_gateway's guild_tags_features_tests.)
		const plain = await createBuilder<GuildMemberResponse>(harness, world.wearer.token)
			.get(`/guilds/${world.other.id}/members/${world.viewer.userId}`)
			.execute();
		expect(plain.user).not.toHaveProperty('tag');
	});

	test('message_author_mentions_and_reply_carry_the_tag_in_routes_and_message_create', async () => {
		await wearing();
		const dispatches = spyDispatches();
		const message = await sendMessage(harness, world.wearer.token, world.other.system_channel_id!, 'hello');
		expect(message.author.tag).toEqual(expectedTag());
		const created = dispatches().find((dispatch) => dispatch.event === 'MESSAGE_CREATE');
		expect((created?.data as unknown as MessageResponse | undefined)?.author.tag).toEqual(expectedTag());
		const reply = await createBuilder<MessageResponse>(harness, world.viewer.token)
			.post(`/channels/${world.other.system_channel_id}/messages`)
			.body({content: `hi <@${world.wearer.userId}>`, message_reference: {message_id: message.id}})
			.execute();
		expect(reply.author).not.toHaveProperty('tag');
		expect(reply.mentions.find((user) => user.id === world.wearer.userId)?.tag).toEqual(expectedTag());
		expect(reply.referenced_message?.author.tag).toEqual(expectedTag());
		const listed = await getMessages(harness, world.viewer.token, world.other.system_channel_id!);
		expect(listed.find((entry) => entry.id === message.id)?.author.tag).toEqual(expectedTag());
	});

	test('reaction_users_carry_the_tag', async () => {
		await wearing();
		const message = await sendMessage(harness, world.viewer.token, world.other.system_channel_id!, 'react here');
		const emojiName = encodeURIComponent('\u{1F44D}');
		await createBuilder(harness, world.wearer.token)
			.put(`/channels/${world.other.system_channel_id}/messages/${message.id}/reactions/${emojiName}/@me`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		const users = await createBuilder<Array<UserPartialResponse> | {users: Array<UserPartialResponse>}>(
			harness,
			world.viewer.token,
		)
			.get(`/channels/${world.other.system_channel_id}/messages/${message.id}/reactions/${emojiName}`)
			.execute();
		const list = Array.isArray(users) ? users : users.users;
		expect(list.find((user) => user.id === world.wearer.userId)?.tag).toEqual(expectedTag());
	});

	test('dm_recipients_relationships_and_profile_carry_the_tag', async () => {
		await wearing();
		const dm = await createDMChannel(harness, world.viewer.token, world.wearer.userId);
		const recipients = (dm as unknown as {recipients: Array<UserPartialResponse>}).recipients;
		expect(recipients.find((user) => user.id === world.wearer.userId)?.tag).toEqual(expectedTag());
		await createBuilder(harness, world.viewer.token)
			.post(`/users/@me/relationships/${world.wearer.userId}`)
			.body({})
			.expect(HTTP_STATUS.OK)
			.execute();
		const relationships = await createBuilder<Array<{id: string; user: UserPartialResponse}>>(
			harness,
			world.viewer.token,
		)
			.get('/users/@me/relationships')
			.execute();
		expect(relationships.find((entry) => entry.id === world.wearer.userId)?.user.tag).toEqual(expectedTag());
		const profile = await createBuilder<{user: UserPartialResponse}>(harness, world.viewer.token)
			.get(`/users/${world.wearer.userId}/profile`)
			.execute();
		expect(profile.user.tag).toEqual(expectedTag());
	});

	test('own_user_ready_and_session_data_carry_the_tag', async () => {
		await wearing();
		const me = await createBuilder<{tag?: unknown}>(harness, world.wearer.token).get('/users/@me').execute();
		expect(me.tag).toEqual(expectedTag());
		const viewerMe = await createBuilder<{tag?: unknown}>(harness, world.viewer.token).get('/users/@me').execute();
		expect(viewerMe.tag).toBeNull();
		const session = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: world.wearer.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		expect(session.data.user?.tag).toEqual(expectedTag());
	});

	// A failed tag lookup never breaks its caller.

	/** Makes every read of the tag tables fail, as a database outage would; answers the undo. */
	function failTagReads() {
		const failure = () => Promise.reject(new Error('tag storage unavailable'));
		const spies = [
			vi.spyOn(GuildTagRepository.prototype, 'getManyWorn').mockImplementation(failure),
			vi.spyOn(GuildTagRepository.prototype, 'getManyGuildTags').mockImplementation(failure),
			vi.spyOn(GuildTagRepository.prototype, 'getWorn').mockImplementation(failure),
		];
		return () => {
			for (const spy of spies) spy.mockRestore();
		};
	}

	function tagWarnings() {
		return logs.entries.filter((entry) => entry.level === 'warn' && /community tag/i.test(entry.message ?? ''));
	}

	test('a_failed_tag_read_answers_no_tag_on_every_path_and_is_not_cached', async () => {
		await wearing();
		const message = await sendMessage(harness, world.wearer.token, world.other.system_channel_id!, 'before');
		clearGuildTagCachesForTesting();
		const warningsBefore = tagWarnings().length;
		const restore = failTagReads();
		const dispatches = spyDispatches();
		try {
			// 1. Message fetch.
			const listed = await getMessages(harness, world.viewer.token, world.other.system_channel_id!);
			expect(listed.find((entry) => entry.id === message.id)?.author).not.toHaveProperty('tag');
			// 2. Message send: answered, and stored once (a client retrying a 500 would post it twice).
			const sent = await sendMessage(harness, world.wearer.token, world.other.system_channel_id!, 'during');
			expect(sent.author).not.toHaveProperty('tag');
			const after = await getMessages(harness, world.viewer.token, world.other.system_channel_id!);
			expect(after.filter((entry) => entry.content === 'during')).toHaveLength(1);
			const created = dispatches().find((dispatch) => dispatch.event === 'MESSAGE_CREATE');
			expect((created?.data as unknown as MessageResponse | undefined)?.author).not.toHaveProperty('tag');
			// 3. The own user: the key is left out (not null), so a client keeps the tag it holds.
			const me = await createBuilder<Record<string, unknown>>(harness, world.wearer.token)
				.get('/users/@me')
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(me).not.toHaveProperty('tag');
			// 4. Member fetch.
			const member = await createBuilder<GuildMemberResponse>(harness, world.viewer.token)
				.get(`/guilds/${world.other.id}/members/${world.wearer.userId}`)
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(member.user).not.toHaveProperty('tag');
			// 5. READY's session data: its user has no tag key.
			const session = await createBuilder<{data: SessionData}>(harness, '')
				.post('/test/rpc-session-init')
				.body({type: 'session', token: world.wearer.token, version: 1, ip: '127.0.0.1'})
				.expect(200)
				.execute();
			expect(session.data.user).toBeDefined();
			expect(session.data.user).not.toHaveProperty('tag');
			// 6. USER_UPDATE: sent, without a tag key.
			await createBuilder(harness, world.wearer.token)
				.patch('/users/@me')
				.body({global_name: 'Renamed'})
				.expect(HTTP_STATUS.OK)
				.execute();
			const userUpdates = dispatches().filter((dispatch) => dispatch.event === 'USER_UPDATE');
			expect(userUpdates.length).toBeGreaterThan(0);
			for (const update of userUpdates) expect(update.data).not.toHaveProperty('tag');
		} finally {
			restore();
		}
		// Logged, rate-limited (one line for the whole outage), and naming no user or community.
		const warnings = tagWarnings().slice(warningsBefore);
		expect(warnings).toHaveLength(1);
		const text = JSON.stringify(warnings[0]);
		for (const id of [world.wearer.userId, world.viewer.userId, world.guild.id, world.other.id]) {
			expect(text).not.toContain(id);
		}
		// The failure was not cached: the next read shows the tag again.
		expect(await memberTag()).toEqual(expectedTag());
		const me = await createBuilder<{tag?: unknown}>(harness, world.wearer.token).get('/users/@me').execute();
		expect(me.tag).toEqual(expectedTag());
	});

	// Hidden and restricted profiles.

	/**
	 * What others, READY and USER_UPDATE show of the wearer's tag, and what the wearer sees of their own. `message` is
	 * one the wearer sent earlier (a restricted account cannot send one).
	 */
	async function tagEverywhere(message: MessageResponse) {
		const member = await memberTag();
		const listed = await getMessages(harness, world.viewer.token, world.other.system_channel_id!);
		const profile = await createBuilder<{user: UserPartialResponse}>(harness, world.viewer.token)
			.get(`/users/${world.wearer.userId}/profile`)
			.execute();
		const session = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: world.wearer.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		const dispatches = spyDispatches();
		await createBuilder(harness, world.wearer.token)
			.patch('/users/@me')
			.body({pronouns: 'they/them'})
			.expect(HTTP_STATUS.OK)
			.execute();
		const userUpdate = dispatches().find((dispatch) => dispatch.event === 'USER_UPDATE');
		const me = await createBuilder<{tag?: unknown}>(harness, world.wearer.token).get('/users/@me').execute();
		const mine = await createBuilder<GuildTagWearResponse>(harness, world.wearer.token)
			.get('/users/@me/guild-tag')
			.execute();
		return {
			member,
			author: listed.find((entry) => entry.id === message.id)?.author.tag,
			profile: profile.user.tag,
			ready: session.data.user?.tag,
			userUpdate: userUpdate?.data.tag,
			me: me.tag,
			mine: mine.tag,
		};
	}

	/** Changes the wearer's account through the test harness, then lets every cache read it again. */
	async function changeWearer(change: {flags?: (flags: bigint) => bigint; emailVerified?: boolean}) {
		const users = getUserRepository();
		const user = await users.findUnique(createUserID(BigInt(world.wearer.userId)));
		if (change.flags) {
			await createBuilder(harness, '')
				.patch(`/test/users/${world.wearer.userId}/flags`)
				.body({flags: change.flags(user!.flags).toString()})
				.expect(HTTP_STATUS.OK)
				.execute();
		}
		if (change.emailVerified !== undefined) {
			await users.patchUpsert(user!.id, {email_verified: change.emailVerified}, user!.toRow());
		}
		await createBuilder(harness, '').post('/test/cache-clear').body({}).expect(HTTP_STATUS.OK).execute();
		clearGuildTagCachesForTesting();
	}

	test('a_hidden_profile_shows_no_tag_to_others_on_any_path', async () => {
		await wearing();
		const message = await sendMessage(harness, world.wearer.token, world.other.system_channel_id!, 'seen?');
		await changeWearer({flags: (flags) => flags | UserFlags.PROFILE_HIDDEN});
		expect(await tagEverywhere(message)).toEqual({
			member: undefined,
			author: undefined,
			profile: undefined,
			// READY and USER_UPDATE are published to others (presences): null.
			ready: null,
			userUpdate: null,
			// The wearer's own reads still answer their choice.
			me: expectedTag(),
			mine: expectedTag(),
		});
		await changeWearer({flags: (flags) => flags & ~UserFlags.PROFILE_HIDDEN});
		expect(await tagEverywhere(message)).toEqual({
			member: expectedTag(),
			author: expectedTag(),
			profile: expectedTag(),
			ready: expectedTag(),
			userUpdate: expectedTag(),
			me: expectedTag(),
			mine: expectedTag(),
		});
	});

	test('a_restricted_profile_shows_no_tag_to_others_on_any_path', async () => {
		await wearing();
		const message = await sendMessage(harness, world.wearer.token, world.other.system_channel_id!, 'seen?');
		await getInstanceConfigRepository().updateAccountsConfig({interaction_tier: InteractionTierModes.ENFORCED});
		try {
			await changeWearer({emailVerified: false});
			expect(await tagEverywhere(message)).toEqual({
				member: undefined,
				author: undefined,
				profile: undefined,
				ready: null,
				userUpdate: null,
				me: expectedTag(),
				mine: expectedTag(),
			});
		} finally {
			await getInstanceConfigRepository().updateAccountsConfig({interaction_tier: InteractionTierModes.LEGACY});
		}
	});

	test('every_user_update_dispatcher_carries_the_worn_tag', async () => {
		// The gateway replaces its copy of the user with a USER_UPDATE: one without the key took the tag off the
		// wearer's presence and member copies. Confirming an email, an attested age, a date of birth, an account claim
		// and an Operator Pass change each send one.
		await wearing();
		const users = getUserRepository();
		const wearerId = createUserID(BigInt(world.wearer.userId));
		const ctx = createApiContext();
		const userUpdates = async (action: () => Promise<unknown>) => {
			const dispatches = spyDispatches();
			await action();
			return dispatches().filter(
				(dispatch) => dispatch.event === 'USER_UPDATE' && dispatch.userId === world.wearer.userId,
			);
		};

		const unverified = await users.findUnique(wearerId);
		const stale = await users.patchUpsert(wearerId, {email_verified: false}, unverified!.toRow());
		const confirmed = await userUpdates(() => confirmEmailOwnership(ctx, stale));
		expect(confirmed).toHaveLength(1);
		expect(confirmed[0]!.data.tag).toEqual(expectedTag());

		const current = await users.findUnique(wearerId);
		const attested = await users.patchUpsert(
			wearerId,
			{attested_age_floor: AttestedAgeFloors.ADULT, age_attested_at: new Date()},
			current!.toRow(),
		);
		const removed = await userUpdates(() => removeAttestedAge(ctx, attested));
		expect(removed).toHaveLength(1);
		expect(removed[0]!.data.tag).toEqual(expectedTag());

		const pass = await userUpdates(() =>
			dispatchOperatorPassUserUpdate(
				{repository: new OperatorPassRepository(), userRepository: users, gatewayService: getGatewayService()},
				wearerId,
			),
		);
		expect(pass).toHaveLength(1);
		expect(pass[0]!.data.tag).toEqual(expectedTag());
		expect(pass[0]!.data).toHaveProperty('operator_pass_since');
	});

	test('every_user_update_goes_through_the_tag_aware_dispatcher', () => {
		// A USER_UPDATE built anywhere else would leave `tag` out (see the test above): the date of birth and account
		// claim paths need a whole sign-up flow, so this scan holds every sender to UserMappers.dispatchUserUpdate.
		const root = resolve(__dirname, '../../..');
		const offenders = readdirSync(root, {recursive: true, encoding: 'utf8'})
			.filter((path) => path.endsWith('.ts') && !/(^|\/)tests?\/|\.test\.ts$/.test(path))
			.filter((path) => !path.endsWith('api/user/UserMappers.ts'))
			.filter((path) => /event:\s*'USER_UPDATE'/.test(readFileSync(resolve(root, path), 'utf8')));
		expect(offenders).toEqual([]);
	});

	// Edits and removals reach wearers.

	test('guild_edit_changes_what_wearers_show_and_sends_one_event', async () => {
		await wearing();
		expect(await memberTag()).toEqual(expectedTag());
		const dispatches = spyDispatches();
		await setTag({text: 'NEW', badge: {emoji_name: '\u{1F9CA}'}})
			.expect(HTTP_STATUS.OK)
			.execute();
		const sent = dispatches();
		const tagUpdates = sent.filter((dispatch) => dispatch.event === 'GUILD_TAG_UPDATE');
		expect(tagUpdates).toEqual([
			{
				guildId: world.guild.id,
				event: 'GUILD_TAG_UPDATE',
				data: {guild_id: world.guild.id, tag: {text: 'NEW', badge: {emoji_name: '\u{1F9CA}'}}},
			},
		]);
		expect(Object.keys(tagUpdates[0]!.data).sort()).toEqual(
			Object.keys(fixture<Record<string, unknown>>('guild_tag_update_event.json')).sort(),
		);
		expect(sent.filter((dispatch) => dispatch.event === 'GUILD_UPDATE')).toHaveLength(1);
		// No event per wearer from the request itself: the edit walk sends them (below).
		expect(
			sent.filter((dispatch) => dispatch.event === 'GUILD_MEMBER_UPDATE' || dispatch.event === 'USER_UPDATE'),
		).toEqual([]);
		expect(await memberTag()).toEqual(expectedTag('NEW', {emoji_name: '\u{1F9CA}'}));
		expect(await storedWorn()).toBe(world.guild.id);
	});

	// Edits reach those outside the community (who hold the wearer, not the guild).

	async function ledger() {
		return harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf');
	}

	function byEvent(sent: Array<Dispatch>, event: string) {
		return sent.filter((dispatch) => dispatch.event === event);
	}

	test('an_edit_reaches_those_outside_the_community_through_a_walk_of_its_wearers', async () => {
		await wearing();
		// A tag set from none is a new generation: nobody wears it yet, so nothing is walked.
		expect(tagJobs('tag_edit')).toEqual([]);
		const dispatches = spyDispatches();
		const before = Date.now();
		await setTag({text: 'NEW', badge: {emoji_name: '\u{1F9CA}'}})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(tagJobs('tag_edit')).toEqual([{kind: 'tag_edit', guildId: world.guild.id, ledgerAt: expect.any(String)}]);
		expect(await ledger()).toEqual([`tag_edit:${world.guild.id}`]);
		// It runs once every API process's tag cache has let the previous tag go, so the user objects it sends are the
		// last word over any built from a stale cache meanwhile (a message, a member list).
		const queued = worker.recorded.find((job) => (job.payload as {kind?: string}).kind === 'tag_edit');
		expect(queued?.runAt?.getTime()).toBeGreaterThanOrEqual(before + GUILD_TAG_CACHE_TTL_MS);
		await drain();
		const sent = dispatches();
		const edited = expectedTag('NEW', {emoji_name: '\u{1F9CA}'});
		// The wearer's own update: the gateway publishes it to everyone who receives their presence (friends, DM
		// partners, every community they are in), exactly as a change of their own.
		const userUpdates = byEvent(sent, 'USER_UPDATE');
		expect(userUpdates.map((dispatch) => dispatch.userId)).toEqual([world.wearer.userId]);
		expect(userUpdates[0]!.data.tag).toEqual(edited);
		// And a member update in each of the wearer's communities, so the gateway's member copies of an offline or
		// invisible wearer (whose presence publishes nothing) carry the new text too.
		const memberUpdates = byEvent(sent, 'GUILD_MEMBER_UPDATE');
		expect(memberUpdates.map((dispatch) => dispatch.guildId).sort()).toEqual([world.guild.id, world.other.id].sort());
		for (const update of memberUpdates) {
			expect((update.data as unknown as GuildMemberResponse).user.tag).toEqual(edited);
		}
		// Nothing else changes: the choice and the index stay, and the walk is off the ledger.
		expect(await storedWorn()).toBe(world.guild.id);
		expect(await indexed()).toEqual([world.wearer.userId]);
		expect(await ledger()).toEqual([]);
		expect(byEvent(sent, 'GUILD_TAG_UPDATE')).toHaveLength(1);
	});

	test('a_change_wearers_do_not_show_walks_nobody', async () => {
		await wearing();
		// Only the invite changes: wearers show the same text and badge.
		const invite = await permanentInvite();
		const dispatches = spyDispatches();
		await setTag({text: 'CUBE', badge: {emoji_id: world.emoji.id}, invite_code: invite.code})
			.expect(HTTP_STATUS.OK)
			.execute();
		// The invite deleted: the tag loses it, and still nothing wearers show changed.
		await createBuilder(harness, world.owner.token)
			.delete(`/invites/${invite.code}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect((await guilds.findUnique(createGuildID(BigInt(world.guild.id))))?.tag?.inviteCode).toBeNull();
		expect(tagJobs('tag_edit')).toEqual([]);
		expect(await ledger()).toEqual([]);
		await drain();
		expect(byEvent(dispatches(), 'USER_UPDATE')).toEqual([]);
	});

	test('a_dropped_badge_reaches_those_outside_the_community', async () => {
		await wearing();
		const dispatches = spyDispatches();
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.guild.id}/emojis/${world.emoji.id}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect(tagJobs('tag_edit')).toHaveLength(1);
		await drain();
		const userUpdates = byEvent(dispatches(), 'USER_UPDATE');
		expect(userUpdates.map((dispatch) => dispatch.userId)).toEqual([world.wearer.userId]);
		expect(userUpdates[0]!.data.tag).toEqual(expectedTag('CUBE', null));
	});

	test('edits_in_quick_succession_walk_the_wearers_once_with_the_last_text', async () => {
		await wearing();
		const dispatches = spyDispatches();
		await setTag({text: 'ONE'}).expect(HTTP_STATUS.OK).execute();
		await setTag({text: 'TWO'}).expect(HTTP_STATUS.OK).execute();
		expect(tagJobs('tag_edit')).toHaveLength(2);
		expect(await ledger()).toEqual([`tag_edit:${world.guild.id}`]);
		await drain();
		// The first walk finds a later edit recorded and leaves the wearers to it.
		const userUpdates = byEvent(dispatches(), 'USER_UPDATE');
		expect(userUpdates).toHaveLength(1);
		expect(userUpdates[0]!.data.tag).toEqual(expectedTag('TWO', null));
		expect(await ledger()).toEqual([]);
	});

	test('an_edit_nobody_wears_sends_nothing_more', async () => {
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		const dispatches = spyDispatches();
		await setTag({text: 'NEW'}).expect(HTTP_STATUS.OK).execute();
		await drain();
		const sent = dispatches();
		expect(byEvent(sent, 'USER_UPDATE')).toEqual([]);
		expect(byEvent(sent, 'GUILD_MEMBER_UPDATE')).toEqual([]);
		expect(await ledger()).toEqual([]);
	});

	test('the_edit_walk_reads_the_tag_afresh_and_tells_only_those_who_wear_it', async () => {
		await wearing();
		// A second member who wore the tag of an earlier generation (removed and set again since): shows nothing, and
		// is not told about the edit.
		const former = await account();
		await join(world.guild, former);
		const guildId = createGuildID(BigInt(world.guild.id));
		const current = (await guilds.findUnique(guildId))!;
		await tags.wear(createUserID(BigInt(former.userId)), guildId, current.tag!.generation - 1n, null, new Date());
		// This process caches the tag; another API process then edits it (forgetting only its own caches).
		expect(await memberTag()).toEqual(expectedTag());
		await guilds.upsertPartial(guildId, guildTagToRow({...current.tag!, text: 'NEW'}), current.toRow());
		const ledgerAt = await new GuildTagLedger(harness.kvProvider).add(tagEditEntry(guildId));
		await enqueueGuildTagJob({kind: 'tag_edit', guildId, ledgerAt});
		const dispatches = spyDispatches();
		await drain();
		const userUpdates = byEvent(dispatches(), 'USER_UPDATE');
		expect(userUpdates.map((dispatch) => dispatch.userId)).toEqual([world.wearer.userId]);
		expect(userUpdates[0]!.data.tag).toEqual(expectedTag('NEW'));
		// The edit walk takes nobody's choice off (the removal and reconcile walks do that).
		expect(await storedWorn(former)).toBe(world.guild.id);
		expect(await ledger()).toEqual([]);
	});

	test('the_edit_walk_skips_a_wearer_whose_tag_others_cannot_see', async () => {
		await wearing();
		await changeWearer({flags: (flags) => flags | UserFlags.PROFILE_HIDDEN});
		const dispatches = spyDispatches();
		await setTag({text: 'NEW'}).expect(HTTP_STATUS.OK).execute();
		await drain();
		// Others see no tag on a hidden profile, before and after the edit: nothing to tell them.
		const sent = dispatches();
		expect(byEvent(sent, 'USER_UPDATE')).toEqual([]);
		expect(byEvent(sent, 'GUILD_MEMBER_UPDATE')).toEqual([]);
		expect(await ledger()).toEqual([]);
	});

	test('a_lost_edit_walk_is_queued_again_by_the_cron', async () => {
		await wearing();
		await setTag({text: 'NEW'}).expect(HTTP_STATUS.OK).execute();
		worker.recorded.length = 0;
		const queued: Array<unknown> = [];
		const late = await settlePersonalNameplates({
			clock: () => Date.now() + GUILD_TAG_JOB_RETRY_MS + 1_000,
			queueGuildTagJob: async (job) => void queued.push(job),
		});
		expect(late.guildTagsRequeued).toBe(1);
		expect(queued).toEqual([{kind: 'tag_edit', guildId: BigInt(world.guild.id), ledgerAt: expect.any(Number)}]);
	});

	test('removing_the_tag_clears_wearers_with_a_bounded_job_and_a_consistent_index', async () => {
		await wearing();
		await join(world.guild, world.viewer);
		await wear(world.guild.id, world.viewer).expect(HTTP_STATUS.OK).execute();
		expect((await indexed()).sort()).toEqual([world.wearer.userId, world.viewer.userId].sort());
		const dispatches = spyDispatches();
		await deleteTag().expect(HTTP_STATUS.NO_CONTENT).execute();
		const sent = dispatches();
		expect(sent.filter((dispatch) => dispatch.event === 'GUILD_TAG_UPDATE')).toEqual([
			{
				guildId: world.guild.id,
				event: 'GUILD_TAG_UPDATE',
				data: {...fixture<Record<string, unknown>>('guild_tag_update_removed_event.json'), guild_id: world.guild.id},
			},
		]);
		// Before the walk runs, payloads already carry no tag: the community has none.
		clearGuildTagCachesForTesting();
		expect(await memberTag()).toBeUndefined();
		expect(tagJobs('tag_gone')).toEqual([{kind: 'tag_gone', guildId: world.guild.id, ledgerAt: expect.any(String)}]);
		expect(await harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf')).toEqual([
			`tag_gone:${world.guild.id}`,
		]);
		await drain();
		expect(await storedWorn(world.wearer)).toBeNull();
		expect(await storedWorn(world.viewer)).toBeNull();
		expect(await indexed()).toEqual([]);
		expect(await harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf')).toEqual([]);
		const cleared = dispatches().filter((dispatch) => dispatch.event === 'USER_UPDATE');
		expect(cleared.map((dispatch) => dispatch.userId).sort()).toEqual(
			[world.wearer.userId, world.viewer.userId].sort(),
		);
		for (const update of cleared) expect(update.data.tag).toBeNull();
		// And a member update in each of the wearers' communities, so the gateway's member copies drop the tag.
		const memberUpdates = dispatches().filter((dispatch) => dispatch.event === 'GUILD_MEMBER_UPDATE');
		expect(memberUpdates.length).toBeGreaterThanOrEqual(4);
		for (const update of memberUpdates) {
			expect((update.data as unknown as GuildMemberResponse).user).not.toHaveProperty('tag');
		}
	});

	test('a_tag_removed_and_set_again_is_not_worn_by_the_old_wearers', async () => {
		await wearing();
		await deleteTag().expect(HTTP_STATUS.NO_CONTENT).execute();
		await resetEdits();
		// Set again before the removal walk ran: the old wearers did not choose the new tag.
		await setTag({text: 'NEW'}).expect(HTTP_STATUS.OK).execute();
		clearGuildTagCachesForTesting();
		expect(await memberTag()).toBeUndefined();
		const me = await createBuilder<{tag?: unknown}>(harness, world.wearer.token).get('/users/@me').execute();
		expect(me.tag).toBeNull();
		const mine = await createBuilder<GuildTagWearResponse>(harness, world.wearer.token)
			.get('/users/@me/guild-tag')
			.execute();
		expect(mine).toEqual({tag: null});
		const session = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: world.wearer.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		expect(session.data.user?.tag).toBeNull();
		// The walk then clears the old choice, though the community has a tag again.
		await drain();
		expect(await storedWorn()).toBeNull();
		expect(await indexed()).toEqual([]);
		// Choosing the new tag wears it; an edit afterwards keeps it worn.
		const worn = await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		expect(worn.tag).toEqual(expectedTag('NEW', null));
		await setTag({text: 'NEWR'}).expect(HTTP_STATUS.OK).execute();
		clearGuildTagCachesForTesting();
		expect(await memberTag()).toEqual(expectedTag('NEWR', null));
	});

	test('a_lost_removal_walk_is_queued_again_by_the_cron', async () => {
		await wearing();
		await deleteTag().expect(HTTP_STATUS.NO_CONTENT).execute();
		worker.recorded.length = 0;
		// The job was lost: the ledger entry stays until the cron queues it again once overdue.
		const queued: Array<unknown> = [];
		const early = await settlePersonalNameplates({
			clock: () => Date.now(),
			queueGuildTagJob: async (job) => void queued.push(job),
		});
		expect(early.guildTagsRequeued).toBe(0);
		const late = await settlePersonalNameplates({
			clock: () => Date.now() + GUILD_TAG_JOB_RETRY_MS + 1_000,
			queueGuildTagJob: async (job) => void queued.push(job),
		});
		expect(late.guildTagsRequeued).toBe(1);
		expect(queued).toEqual([{kind: 'tag_gone', guildId: BigInt(world.guild.id), ledgerAt: expect.any(Number)}]);
	});

	/** Deletes a membership as code without community tags does (an old API pod, a rollback): no hook runs. */
	async function removeMembershipSilently(member: TestAccount, guild = world.guild) {
		const rows = guilds as unknown as {deleteMemberRows(guildId: bigint, userId: bigint): Promise<void>};
		await rows.deleteMemberRows(createGuildID(BigInt(guild.id)), createUserID(BigInt(member.userId)));
	}

	test('a_lost_wearer_left_job_is_repaired_by_the_reconcile_walk', async () => {
		await wearing();
		const stays = await account();
		await join(world.guild, stays);
		await wear(world.guild.id, stays).expect(HTTP_STATUS.OK).execute();
		await leaveGuild(harness, world.wearer.token, world.guild.id);
		// A guild-only entry, never a user id; the wearer_left job is lost.
		expect(await harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf')).toEqual([
			`reconcile:${world.guild.id}`,
		]);
		worker.clear();
		const queued: Array<unknown> = [];
		const late = await settlePersonalNameplates({
			clock: () => Date.now() + GUILD_TAG_JOB_RETRY_MS + 1_000,
			queueGuildTagJob: async (job) => void queued.push(job),
		});
		expect(late.guildTagsRequeued).toBe(1);
		expect(queued).toEqual([{kind: 'reconcile', guildId: BigInt(world.guild.id), ledgerAt: expect.any(Number)}]);
		expect(await storedWorn()).toBe(world.guild.id);
		const ledgerAt = (queued[0] as {ledgerAt: number}).ledgerAt;
		await clearGuildTagWearers({kind: 'reconcile', guildId: world.guild.id, ledgerAt: String(ledgerAt)}, {
			logger: {info: () => {}},
		} as never);
		// The member who left is cleared; the member who stays keeps it; the entry is gone.
		expect(await storedWorn()).toBeNull();
		expect(await storedWorn(stays)).toBe(world.guild.id);
		expect(await indexed()).toEqual([stays.userId]);
		expect(await harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf')).toEqual([]);
	});

	test('operator_reconcile_clears_every_tagged_communitys_departed_wearers', async () => {
		await wearing();
		await setTag({text: 'OTHR'}, world.other).expect(HTTP_STATUS.OK).execute();
		await wear(world.other.id, world.viewer).expect(HTTP_STATUS.OK).execute();
		const stays = await account();
		await join(world.guild, stays);
		await wear(world.guild.id, stays).expect(HTTP_STATUS.OK).execute();
		// Memberships removed while old code ran: nothing was queued or recorded.
		await removeMembershipSilently(world.wearer, world.guild);
		await removeMembershipSilently(world.viewer, world.other);
		expect(tagJobs()).toEqual([]);
		expect(await harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf')).toEqual([]);
		const unprivileged = await createStaff(harness, [AdminACLs.GUILD_LOOKUP]);
		await createBuilder(harness, unprivileged.token)
			.post('/admin/guild-tags/reconciles')
			.header('X-Audit-Log-Reason', INTERNAL_NOTE)
			.body({})
			.expect(HTTP_STATUS.FORBIDDEN)
			.execute();
		const staff = await createStaff(harness, [AdminACLs.GUILD_UPDATE_SETTINGS]);
		const answer = await createBuilder<{success: boolean}>(harness, staff.token)
			.post('/admin/guild-tags/reconciles')
			.header('X-Audit-Log-Reason', INTERNAL_NOTE)
			.body({})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(answer).toEqual({success: true});
		await drain();
		expect(await storedWorn(world.wearer)).toBeNull();
		expect(await storedWorn(world.viewer)).toBeNull();
		expect(await storedWorn(stays)).toBe(world.guild.id);
		expect(await indexed(world.guild)).toEqual([stays.userId]);
		expect(await indexed(world.other)).toEqual([]);
		expect(await harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf')).toEqual([]);
	});

	test('leaving_kick_and_ban_take_the_tag_off', async () => {
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		const kicked = await account();
		const banned = await account();
		for (const member of [kicked, banned]) {
			await join(world.guild, member);
			await wear(world.guild.id, member).expect(HTTP_STATUS.OK).execute();
		}
		await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		await leaveGuild(harness, world.wearer.token, world.guild.id);
		await createBuilder(harness, world.owner.token)
			.delete(`/guilds/${world.guild.id}/members/${kicked.userId}`)
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		await createBuilder(harness, world.owner.token)
			.put(`/guilds/${world.guild.id}/bans/${banned.userId}`)
			.body({})
			.expect(HTTP_STATUS.NO_CONTENT)
			.execute();
		expect(tagJobs('wearer_left')).toHaveLength(3);
		await drain();
		for (const member of [world.wearer, kicked, banned]) expect(await storedWorn(member)).toBeNull();
		expect(await indexed()).toEqual([]);
	});

	test('rejoining_before_the_job_runs_keeps_the_tag', async () => {
		await setTag({text: 'CUBE'}).expect(HTTP_STATUS.OK).execute();
		await wear(world.guild.id).expect(HTTP_STATUS.OK).execute();
		await leaveGuild(harness, world.wearer.token, world.guild.id);
		await join(world.guild, world.wearer);
		await drain();
		expect(await storedWorn()).toBe(world.guild.id);
	});

	test('leaving_another_community_keeps_the_tag', async () => {
		await wearing();
		await leaveGuild(harness, world.wearer.token, world.other.id);
		expect(tagJobs()).toEqual([]);
		expect(await storedWorn()).toBe(world.guild.id);
	});

	test('guild_deletion_clears_wearers', async () => {
		await wearing();
		// The walk runs the moment it is queued, as a free worker would: it must find the community gone.
		const inline = new SyncTaskWorkerService({[CLEAR_GUILD_TAG_WEARERS_TASK]: clearGuildTagWearers});
		const queued = vi.spyOn(inline, 'addJob');
		setInjectedWorkerService(inline);
		await guilds.delete(createGuildID(BigInt(world.guild.id)));
		expect(
			queued.mock.calls.filter(
				([task, payload]) => task === CLEAR_GUILD_TAG_WEARERS_TASK && payload.kind === 'tag_gone',
			),
		).toHaveLength(1);
		expect(await guilds.findUnique(createGuildID(BigInt(world.guild.id)))).toBeNull();
		expect(await storedWorn()).toBeNull();
		expect(await indexed()).toEqual([]);
		expect(await harness.kvProvider.zrangebyscore(GUILD_TAG_JOBS_KEY, '-inf', '+inf')).toEqual([]);
	});

	// The tag card.

	test('tag_card_is_visible_to_any_logged_in_user_and_404_without_a_tag', async () => {
		const stranger = await account();
		await createBuilder(harness, stranger.token)
			.get(`/guild-tags/${world.guild.id}`)
			.expect(HTTP_STATUS.NOT_FOUND)
			.execute();
		const invite = await permanentInvite();
		await setTag({text: 'CUBE', badge: {emoji_id: world.emoji.id}, invite_code: invite.code})
			.expect(HTTP_STATUS.OK)
			.execute();
		const card = await createBuilder<GuildTagCardResponse>(harness, stranger.token)
			.get(`/guild-tags/${world.guild.id}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(card).toEqual({
			guild_id: world.guild.id,
			name: 'Cube Club',
			icon: null,
			tag: {text: 'CUBE', badge: {emoji_id: world.emoji.id, emoji_name: 'cube', animated: false}},
			invite_code: invite.code,
		});
		expect(Object.keys(card).sort()).toEqual(Object.keys(fixture<Record<string, unknown>>('tag_card.json')).sort());
		const missing = await createBuilder(harness, stranger.token).get('/guild-tags/1530000000000009999').executeRaw();
		const noTag = await createBuilder(harness, stranger.token).get(`/guild-tags/${world.other.id}`).executeRaw();
		for (const answer of [missing, noTag]) {
			expect(answer.response.status).toBe(HTTP_STATUS.NOT_FOUND);
			expect(answer.json).toEqual(expect.objectContaining({code: APIErrorCodes.UNKNOWN_GUILD}));
		}
		await createBuilderWithoutAuth(harness)
			.get(`/guild-tags/${world.guild.id}`)
			.expect(HTTP_STATUS.UNAUTHORIZED)
			.execute();
		for (let index = 0; index < 30; index++) {
			await createBuilder(harness, stranger.token)
				.get(`/guild-tags/${world.guild.id}`)
				.header(ENABLE_RATE_LIMITS, 'true')
				.expect(HTTP_STATUS.OK)
				.execute();
		}
		await createBuilder(harness, stranger.token)
			.get(`/guild-tags/${world.guild.id}`)
			.header(ENABLE_RATE_LIMITS, 'true')
			.expect(429)
			.execute();
	});

	test('tag_card_follows_the_guild_icon_rule_and_hides_unavailable_communities', async () => {
		await wearing();
		const stranger = await account();
		const guildId = createGuildID(BigInt(world.guild.id));
		const card = () =>
			createBuilder<GuildTagCardResponse>(harness, stranger.token).get(`/guild-tags/${world.guild.id}`).executeRaw();
		const withFeatures = async (features: Array<string>) => {
			const before = await guilds.findUnique(guildId);
			await guilds.upsertPartial(guildId, {features: new Set(features)}, before!.toRow());
			clearGuildTagCachesForTesting();
		};
		// An animated icon without ANIMATED_ICON is answered still, as the guild object answers it.
		await withFeatures([]);
		const current = await guilds.findUnique(guildId);
		await guilds.upsertPartial(guildId, {icon_hash: 'a_icon1530'}, current!.toRow());
		const guildObject = await createBuilder<GuildResponse>(harness, world.wearer.token)
			.get(`/guilds/${world.guild.id}`)
			.execute();
		const still = await card();
		expect(still.response.status).toBe(HTTP_STATUS.OK);
		expect((still.json as unknown as GuildTagCardResponse).icon).toBe(guildObject.icon);
		expect((still.json as unknown as GuildTagCardResponse).icon).toBe('icon1530');
		await withFeatures([GuildFeatures.ANIMATED_ICON]);
		expect(((await card()).json as unknown as GuildTagCardResponse).icon).toBe('a_icon1530');
		// A community withheld by an enforcement (or pending deletion): the same 404 as no tag, and no tag on users.
		for (const feature of [
			GuildFeatures.UNAVAILABLE_FOR_EVERYONE,
			GuildFeatures.UNAVAILABLE_FOR_EVERYONE_BUT_STAFF,
			GuildFeatures.UNAVAILABLE_HIDDEN,
		]) {
			await withFeatures([feature]);
			const hidden = await card();
			expect(hidden.response.status, feature).toBe(HTTP_STATUS.NOT_FOUND);
			expect(hidden.json, feature).toEqual(expect.objectContaining({code: APIErrorCodes.UNKNOWN_GUILD}));
			expect(await memberTag(), feature).toBeUndefined();
		}
		await withFeatures([]);
		expect((await card()).response.status).toBe(HTTP_STATUS.OK);
		expect(await memberTag()).toEqual(expectedTag());
	});

	// The community switch.

	test('hide_other_tags_is_bit_3_set_with_the_mask_and_clients_enforce_it', async () => {
		await wearing();
		const patch = (body: Record<string, unknown>) =>
			createBuilder<GuildResponse>(harness, world.owner.token).patch(`/guilds/${world.other.id}`).body(body);
		const set = await patch(fixture('patch_hide_other_tags_request.json')).expect(HTTP_STATUS.OK).execute();
		expect(set.nameplate_flags).toBe(HIDE_OTHER_TAGS);
		// A client that knows only bit 0 never clears bit 3.
		const legacy = await patch(fixture('patch_legacy_request.json')).expect(HTTP_STATUS.OK).execute();
		expect(legacy.nameplate_flags).toBe(HIDE_OTHER_TAGS);
		await patch({nameplate_flags: 9, nameplate_flags_mask: 9}).expect(HTTP_STATUS.OK).execute();
		expect((await guilds.findUnique(createGuildID(BigInt(world.other.id))))?.nameplateFlags).toBe(9);
		await expectInvalidPatch(patch({nameplate_flags: 8, nameplate_flags_mask: 1}), 'nameplate_flags');
		await expectInvalidPatch(patch({nameplate_flags: 8, nameplate_flags_mask: 2}), 'nameplate_flags_mask');
		await expectInvalidPatch(patch({nameplate_flags: 8}), 'nameplate_flags');
		// Clients hide other communities' tags here; the server strips nothing.
		expect(await memberTag()).toEqual(expectedTag());
	});

	async function expectInvalidPatch(
		request: {executeRaw(): Promise<{response: Response; json: unknown}>},
		path: string,
	) {
		const {response, json} = await request.executeRaw();
		expect(response.status, path).toBe(HTTP_STATUS.BAD_REQUEST);
		const answer = json as unknown as {errors?: Array<{path: string}>};
		expect(answer.errors?.map((error) => error.path)).toContain(path);
	}

	// Admin.

	test('admin_clears_a_users_worn_tag_and_is_audited', async () => {
		await wearing();
		const staff = await createStaff(harness);
		const before = new Set((await getAdminRepository().listAllAuditLogsPaginated(100000)).map((log) => log.logId));
		const dispatches = spyDispatches();
		await createBuilder(harness, staff.token)
			.delete(`/admin/users/${world.wearer.userId}/profile-fields`)
			.header('X-Audit-Log-Reason', INTERNAL_NOTE)
			.body({fields: ['guild_tag'], basis: {type: 'housekeeping'}})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(await storedWorn()).toBeNull();
		expect(await indexed()).toEqual([]);
		expect(dispatches().filter((dispatch) => dispatch.event === 'USER_UPDATE')[0]?.data.tag).toBeNull();
		const audit = (await getAdminRepository().listAllAuditLogsPaginated(100000)).filter(
			(log) => !before.has(log.logId),
		);
		expect(audit.map((log) => ({action: log.action, metadata: Object.fromEntries(log.metadata)}))).toEqual([
			{action: 'clear_fields', metadata: expect.objectContaining({fields: 'guild_tag', basis: 'housekeeping'})},
		]);
	});

	test('admin_clears_a_guilds_tag_and_is_audited', async () => {
		await wearing();
		const staff = await createStaff(harness);
		const before = new Set((await getAdminRepository().listAllAuditLogsPaginated(100000)).map((log) => log.logId));
		const dispatches = spyDispatches();
		await createBuilder(harness, staff.token)
			.patch(`/admin/guilds/${world.guild.id}`)
			.header('X-Audit-Log-Reason', INTERNAL_NOTE)
			.body({fields: ['tag']})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect((await guilds.findUnique(createGuildID(BigInt(world.guild.id))))?.tag).toBeNull();
		const sent = dispatches();
		expect(sent.filter((dispatch) => dispatch.event === 'GUILD_TAG_UPDATE')).toHaveLength(1);
		const updates = sent.filter((dispatch) => dispatch.event === 'GUILD_UPDATE');
		expect(updates[updates.length - 1]?.data.tag).toBeNull();
		await drain();
		expect(await storedWorn()).toBeNull();
		const audit = (await getAdminRepository().listAllAuditLogsPaginated(100000)).filter(
			(log) => !before.has(log.logId),
		);
		expect(audit.map((log) => ({action: log.action, metadata: Object.fromEntries(log.metadata)}))).toEqual([
			{action: 'clear_fields', metadata: expect.objectContaining({fields: 'tag'})},
		]);
	});

	test('logs_never_pair_a_user_with_a_guild', () => {
		expect(logs.entries.length).toBeGreaterThan(0);
		const ids = [world.wearer.userId, world.viewer.userId];
		const guildIds = [world.guild.id, world.other.id];
		const pairing = logs.entries.filter((entry) => {
			if (!/tag/i.test(`${entry.message ?? ''}`)) return false;
			const text = `${entry.message ?? ''} ${JSON.stringify(entry.fields, (_key, value: unknown) => {
				if (typeof value === 'bigint') return value.toString();
				if (value instanceof Error) return value.message;
				return value;
			})}`;
			return ids.some((id) => text.includes(id)) && guildIds.some((id) => text.includes(id));
		});
		expect(pairing).toEqual([]);
	});
});

describe('Community tags: capability', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	async function sessionReady(): Promise<SessionData> {
		const account = await createTestAccount(harness);
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1'})
			.expect(200)
			.execute();
		return response.data;
	}

	async function features(): Promise<Record<string, unknown>> {
		const answer = await createBuilderWithoutAuth<{features: Record<string, unknown>}>(harness)
			.get('/.well-known/fluxer')
			.execute();
		return answer.features;
	}

	async function withLimitsEverywhere(values: Record<string, number>, body: () => Promise<void>) {
		const admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (rules: LimitConfigSnapshot['rules']) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions: current.limit_config.traitDefinitions, rules}})
				.expect(200)
				.execute();
		};
		const everyRule = current.limit_config.rules.map((rule) => ({...rule, limits: {...rule.limits, ...values}}));
		await write([...everyRule, {id: 'tags_everyone', limits: values}]);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules);
		}
	}

	test('discovery_and_session_data_advertise_guild_tags', async () => {
		const shown = await features();
		for (const [key, value] of Object.entries(fixture<Record<string, boolean>>('discovery_features.json'))) {
			expect(shown[key], key).toBe(value);
		}
		const session = await sessionReady();
		expect(session.enabled_gateway_features).toContain('guild_tags');
		expect(session.disabled_gateway_features).toBeUndefined();
	});

	test('zero_everywhere_turns_the_capability_and_user_tags_off', async () => {
		const owner = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'Tagged');
		await createBuilder(harness, owner.token).put(`/guilds/${guild.id}/tag`).body({text: 'TAG'}).expect(200).execute();
		await createBuilder(harness, owner.token)
			.put('/users/@me/guild-tag')
			.body({guild_id: guild.id})
			.expect(200)
			.execute();
		const before = await createBuilder<{user: UserPartialResponse}>(harness, owner.token)
			.get(`/guilds/${guild.id}/members/${owner.userId}`)
			.execute();
		expect(before.user.tag?.text).toBe('TAG');
		await withLimitsEverywhere({feature_guild_tags: 0}, async () => {
			expect((await features()).guild_tags).toBe(false);
			const session = await sessionReady();
			expect(session.disabled_gateway_features).toEqual(['guild_tags']);
			expect(session.enabled_gateway_features).toContain('guild_tags');
			const after = await createBuilder<{user: UserPartialResponse}>(harness, owner.token)
				.get(`/guilds/${guild.id}/members/${owner.userId}`)
				.execute();
			expect(after.user).not.toHaveProperty('tag');
		});
		expect((await features()).guild_tags).toBe(true);
	});

	test('availability_follows_the_rules', () => {
		const snapshot = (rules: LimitConfigSnapshot['rules']): LimitConfigSnapshot => ({traitDefinitions: [], rules});
		expect(guildTagsAvailable(null)).toBe(true);
		expect(guildTagsAvailable(snapshot([{id: 'off', limits: {feature_guild_tags: 0}}]))).toBe(false);
	});
});
