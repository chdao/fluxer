// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	type ChannelID,
	createChannelID,
	createGuildID,
	createMessageID,
	createUserID,
	type GuildID,
	type MessageID,
	type UserID,
} from '@app/api/BrandedTypes';
import {ChannelDataRepository} from '@app/api/channel/repositories/ChannelDataRepository';
import {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {setCassandraQueryExecutorForTesting, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {ChannelRow} from '@app/api/database/types/ChannelTypes';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import {clearReadStateChannelMetaCacheForTesting} from '@app/api/read_state/ReadStateChannelMeta';
import {ReadStateRequestService} from '@app/api/read_state/ReadStateRequestService';
import type {ReadStateService} from '@app/api/read_state/ReadStateService';
import {type UnreadCountEntry, UnreadCountService} from '@app/api/read_state/UnreadCountService';
import {Channels} from '@app/api/Tables';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {
	UNREAD_COUNT_CONCURRENCY,
	UNREAD_COUNT_MAX_CHANNELS,
	UNREAD_COUNT_REQUEST_BUDGET_MS,
} from '@fluxer/constants/src/UnreadCountConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {snowflakeToDate, TIMESTAMP_SHIFT} from '@fluxer/snowflake/src/Snowflake';
import * as BucketUtils from '@fluxer/snowflake/src/SnowflakeBuckets';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const USER_ID = createUserID(1_000n);
const AUTHOR_ID = createUserID(7n);
const GUILD_A = createGuildID(100n);
const GUILD_B = createGuildID(200n);
const GUILD_C = createGuildID(300n);
const GUILD_LEFT = createGuildID(400n);

/** A snowflake inside the given 10-day bucket, `seq` milliseconds after the bucket starts. */
function idIn(bucket: number, seq: number): bigint {
	return (BigInt(bucket) * BucketUtils.SNOWFLAKE_BUCKET_SIZE_MS + BigInt(seq)) << TIMESTAMP_SHIFT;
}

let executor: InMemoryCassandraQueryExecutor;
let messages: MessageDataRepository;
let nextChannel = 0n;
let nextMessage = 0;

type ViewableAnswer = Array<ChannelID> | 'throws' | 'hangs';

/**
 * The gateway: answers `getViewableChannels` from a table and records its calls; `getUserPermissions` answers View
 * Channel and Read Message History unless `permissions` says otherwise; `getGuildData` answers a community that is
 * not age-restricted and has no history cutoff unless `guilds` says otherwise.
 */
class FakeGateway {
	readonly viewable = new Map<GuildID, ViewableAnswer>();
	readonly calls: Array<{guildId: GuildID; userId: UserID}> = [];
	readonly permissions = new Map<ChannelID, bigint | 'throws'>();
	readonly permissionCalls: Array<ChannelID> = [];
	/** While set, every `getUserPermissions` call waits for it before answering. */
	permissionHold: Promise<void> | null = null;
	readonly guilds = new Map<GuildID, Partial<GuildResponse> | 'throws'>();
	readonly guildCalls: Array<GuildID> = [];

	async getViewableChannels(params: {guildId: GuildID; userId: UserID}): Promise<Array<ChannelID>> {
		this.calls.push(params);
		const answer = this.viewable.get(params.guildId);
		if (answer === undefined || answer === 'throws') throw new Error('Unknown guild');
		if (answer === 'hangs') return new Promise<Array<ChannelID>>(() => {});
		return answer;
	}

	async getUserPermissions(params: {guildId: GuildID; userId: UserID; channelId?: ChannelID}): Promise<bigint> {
		this.permissionCalls.push(params.channelId!);
		if (this.permissionHold) await this.permissionHold;
		const answer =
			this.permissions.get(params.channelId!) ?? Permissions.VIEW_CHANNEL | Permissions.READ_MESSAGE_HISTORY;
		if (answer === 'throws') throw new Error('gateway down');
		return answer;
	}

	async getGuildData(params: {guildId: GuildID; userId: UserID}): Promise<GuildResponse> {
		this.guildCalls.push(params.guildId);
		const answer = this.guilds.get(params.guildId) ?? {};
		if (answer === 'throws') throw new Error('gateway down');
		return {id: params.guildId.toString(), nsfw_level: 0, message_history_cutoff: null, ...answer} as GuildResponse;
	}

	allow(guildId: GuildID, channelId: ChannelID): void {
		const answer = this.viewable.get(guildId);
		this.viewable.set(guildId, [...(Array.isArray(answer) ? answer : []), channelId]);
	}
}

class FakeMemberships {
	readonly guildIds = new Set<GuildID>();
	calls = 0;

	async getUserGuildIds(_userId: UserID): Promise<Array<GuildID>> {
		this.calls += 1;
		return [...this.guildIds];
	}
}

let gateway: FakeGateway;
let memberships: FakeMemberships;
let channelRows: ChannelDataRepository;

function service(options: {viewableTimeoutMs?: number} = {}): UnreadCountService {
	return new UnreadCountService(messages, gateway, memberships, channelRows, options);
}

function channelRow(channelId: ChannelID, guildId: GuildID | null, type: number): ChannelRow {
	return {
		channel_id: channelId,
		guild_id: guildId,
		type,
		name: guildId === null ? null : `channel-${channelId}`,
		topic: null,
		icon_hash: null,
		url: null,
		parent_id: null,
		position: 0,
		owner_id: null,
		recipient_ids: null,
		nsfw: false,
		content_warning_level: null,
		content_warning_text: null,
		rate_limit_per_user: 0,
		bitrate: null,
		user_limit: null,
		voice_connection_limit: null,
		rtc_region: null,
		rtc_p2p: null,
		last_message_id: null,
		last_pin_timestamp: null,
		permission_overwrites: null,
		nicks: null,
		soft_deleted: false,
		indexed_at: null,
		version: 1,
	};
}

function messageRow(channelId: ChannelID, messageId: MessageID): MessageRow {
	return {
		channel_id: channelId,
		bucket: BucketUtils.makeBucket(messageId),
		message_id: messageId,
		author_id: AUTHOR_ID,
		type: 0,
		webhook_id: null,
		webhook_name: null,
		webhook_avatar_hash: null,
		content: 'hello',
		edited_timestamp: null,
		pinned_timestamp: null,
		flags: 0,
		mention_everyone: false,
		mention_users: null,
		mention_roles: null,
		mention_channels: null,
		attachments: null,
		embeds: null,
		sticker_items: null,
		message_reference: null,
		message_snapshots: null,
		call: null,
		has_reaction: false,
		version: 1,
	};
}

/** Creates a channel with `count` messages; returns the channel and its message ids, oldest first. */
async function channel(
	guildId: GuildID | null,
	count: number,
	options: {type?: number; viewable?: boolean; nsfw?: boolean | null; parentId?: ChannelID} = {},
): Promise<{channelId: ChannelID; ids: Array<MessageID>}> {
	nextChannel += 1n;
	const channelId = createChannelID(idIn(1, Number(nextChannel)));
	await upsertOne(
		Channels.upsertAll({
			...channelRow(channelId, guildId, options.type ?? ChannelTypes.GUILD_TEXT),
			...(options.nsfw !== undefined ? {nsfw: options.nsfw} : {}),
			parent_id: options.parentId ?? null,
		}),
	);
	const ids: Array<MessageID> = [];
	for (let i = 0; i < count; i += 1) {
		nextMessage += 1;
		const id = createMessageID(idIn(4, nextMessage));
		await messages.upsertMessage(messageRow(channelId, id), null);
		ids.push(id);
	}
	if (guildId !== null && options.viewable !== false) gateway.allow(guildId, channelId);
	return {channelId, ids};
}

function ids(entries: Array<UnreadCountEntry>): Array<ChannelID> {
	return entries.map((entry) => entry.channelId);
}

describe('UnreadCountService.countFor', () => {
	beforeEach(() => {
		executor = new InMemoryCassandraQueryExecutor();
		setCassandraQueryExecutorForTesting(executor);
		clearReadStateChannelMetaCacheForTesting();
		messages = new MessageDataRepository();
		gateway = new FakeGateway();
		memberships = new FakeMemberships();
		channelRows = new ChannelDataRepository();
		for (const guildId of [GUILD_A, GUILD_B, GUILD_C]) memberships.guildIds.add(guildId);
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		clearReadStateChannelMetaCacheForTesting();
	});

	it('counts_a_viewable_community_channel_from_its_marker', async () => {
		const {channelId, ids: messageIds} = await channel(GUILD_A, 5);
		const marker = messageIds[1]!;

		const result = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [channelId],
			markers: new Map([[channelId, marker]]),
		});

		expect(result).toEqual([{channelId, lastMessageId: marker, unreadCount: 3, unreadThrough: messageIds[4]}]);
	});

	it('counts_from_the_start_without_a_marker', async () => {
		const {channelId, ids: messageIds} = await channel(GUILD_A, 4);
		const empty = await channel(GUILD_A, 0);

		const result = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [channelId, empty.channelId],
			markers: new Map([[empty.channelId, null]]),
		});

		expect(result).toEqual([
			{channelId, lastMessageId: null, unreadCount: 4, unreadThrough: messageIds[3]},
			{channelId: empty.channelId, lastMessageId: null, unreadCount: 0, unreadThrough: null},
		]);
	});

	it('no_count_for_a_channel_the_user_cannot_view', async () => {
		const visible = await channel(GUILD_A, 2);
		const hidden = await channel(GUILD_A, 2, {viewable: false});
		const left = await channel(GUILD_LEFT, 2);
		const unknownGuild = createGuildID(999n);
		memberships.guildIds.add(unknownGuild);
		const ofUnknownGuild = await channel(unknownGuild, 2, {viewable: false});
		nextChannel += 1n;
		const missing = createChannelID(idIn(1, Number(nextChannel)));

		const all = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [visible.channelId, hidden.channelId, left.channelId, ofUnknownGuild.channelId, missing],
			markers: new Map(),
		});
		expect(ids(all)).toEqual([visible.channelId]);
		expect(
			gateway.calls.map((call) => call.guildId),
			'a guild the user left is not asked about',
		).not.toContain(GUILD_LEFT);

		const forMissing = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [missing],
			markers: new Map(),
		});
		expect(forMissing).toEqual([]);
		for (const forbidden of [hidden.channelId, left.channelId, ofUnknownGuild.channelId]) {
			const result = await service().countFor({
				userId: USER_ID,
				nsfwAllowed: true,
				channelIds: [forbidden],
				markers: new Map(),
			});
			expect(result, 'a forbidden channel answers like one that does not exist').toEqual(forMissing);
		}
	});

	it('dms_threads_and_categories_are_left_out', async () => {
		const text = await channel(GUILD_A, 1);
		const voice = await channel(GUILD_A, 1, {type: ChannelTypes.GUILD_VOICE});
		const dm = await channel(null, 3, {type: ChannelTypes.DM});
		const groupDm = await channel(null, 3, {type: ChannelTypes.GROUP_DM});
		const category = await channel(GUILD_A, 0, {type: ChannelTypes.GUILD_CATEGORY});
		const threads = await Promise.all(
			[ChannelTypes.PUBLIC_THREAD, ChannelTypes.PRIVATE_THREAD, ChannelTypes.ANNOUNCEMENT_THREAD].map((type) =>
				channel(GUILD_A, 2, {type}),
			),
		);

		const result = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [
				text.channelId,
				voice.channelId,
				dm.channelId,
				groupDm.channelId,
				category.channelId,
				...threads.map((thread) => thread.channelId),
			],
			markers: new Map(),
		});

		expect(ids(result)).toEqual([text.channelId, voice.channelId]);
	});

	it('one_viewable_call_per_guild', async () => {
		const channelIds: Array<ChannelID> = [];
		for (const guildId of [GUILD_A, GUILD_B, GUILD_C]) {
			for (let i = 0; i < 10; i += 1) channelIds.push((await channel(guildId, 1)).channelId);
		}

		const result = await service().countFor({userId: USER_ID, nsfwAllowed: true, channelIds, markers: new Map()});

		expect(result).toHaveLength(30);
		expect(gateway.calls.map((call) => call.guildId).sort()).toEqual([GUILD_A, GUILD_B, GUILD_C]);
		expect(gateway.calls.every((call) => call.userId === USER_ID)).toBe(true);
	});

	it('uses_the_given_membership_without_loading_it', async () => {
		const a = await channel(GUILD_A, 1);
		const b = await channel(GUILD_B, 1);

		const result = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [a.channelId, b.channelId],
			markers: new Map(),
			guildIds: new Set([GUILD_B]),
		});

		expect(ids(result)).toEqual([b.channelId]);
		expect(memberships.calls).toBe(0);
	});

	it('a_slow_viewable_call_drops_only_its_guild', async () => {
		const fast = await channel(GUILD_A, 1);
		const slow = await channel(GUILD_B, 1);
		gateway.viewable.set(GUILD_B, 'hangs');

		const started = Date.now();
		const result = await service({viewableTimeoutMs: 50}).countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [fast.channelId, slow.channelId],
			markers: new Map(),
		});

		expect(ids(result)).toEqual([fast.channelId]);
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it('an_aborted_signal_returns_what_is_done', async () => {
		const channelIds: Array<ChannelID> = [];
		for (let i = 0; i < 20; i += 1) channelIds.push((await channel(GUILD_A, 1)).channelId);
		const controller = new AbortController();
		let started = 0;
		const counting = {
			getChannelStates: (channelIds: ReadonlyArray<ChannelID>) => messages.getChannelStates(channelIds),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				started += 1;
				const answer = await messages.countMessagesAfter(...args);
				controller.abort();
				return answer;
			},
		};

		const result = await new UnreadCountService(counting, gateway, memberships, channelRows).countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds,
			markers: new Map(),
			signal: controller.signal,
		});

		expect(started, 'no count starts once the signal is aborted').toBe(UNREAD_COUNT_CONCURRENCY);
		expect(ids(result), 'the counts already running are returned').toEqual(
			channelIds.slice(0, UNREAD_COUNT_CONCURRENCY),
		);

		const none = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds,
			markers: new Map(),
			signal: AbortSignal.abort(),
		});
		expect(none).toEqual([]);
	});

	it('no_permission_call_starts_once_the_signal_is_aborted', async () => {
		const channelIds: Array<ChannelID> = [];
		for (let i = 0; i < 40; i += 1) channelIds.push((await channel(GUILD_A, 1)).channelId);
		let release!: () => void;
		gateway.permissionHold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const controller = new AbortController();

		const counting = service({viewableTimeoutMs: 10_000}).countFor({
			userId: USER_ID,
			nsfwAllowed: false,
			channelIds,
			markers: new Map(),
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(gateway.permissionCalls.length).toBeGreaterThan(0));
		const startedBeforeAbort = gateway.permissionCalls.length;
		expect(startedBeforeAbort, 'one window of permission calls').toBeLessThan(channelIds.length);
		controller.abort();
		release();

		expect(await counting).toEqual([]);
		expect(gateway.permissionCalls.length, 'no permission call starts after the abort').toBe(startedBeforeAbort);
		expect(gateway.guildCalls, 'nor a community lookup').toEqual([]);
	});

	it('no_gateway_call_starts_when_aborted_before_the_viewable_calls', async () => {
		const {channelId} = await channel(GUILD_A, 1);
		const controller = new AbortController();
		const memberOf = {
			getUserGuildIds: async (): Promise<Array<GuildID>> => {
				controller.abort();
				return [GUILD_A];
			},
		};

		const result = await new UnreadCountService(messages, gateway, memberOf, channelRows).countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [channelId],
			markers: new Map(),
			signal: controller.signal,
		});

		expect(result).toEqual([]);
		expect(gateway.calls).toEqual([]);
		expect(gateway.permissionCalls).toEqual([]);
	});

	it('a_failing_count_drops_only_its_channel', async () => {
		const good = await channel(GUILD_A, 2);
		const bad = await channel(GUILD_A, 2);
		const counting = {
			getChannelStates: (channelIds: ReadonlyArray<ChannelID>) => messages.getChannelStates(channelIds),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				if (args[0] === bad.channelId) throw new Error('database down');
				return messages.countMessagesAfter(...args);
			},
		};

		const result = await new UnreadCountService(counting, gateway, memberships, channelRows).countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [bad.channelId, good.channelId],
			markers: new Map(),
		});

		expect(ids(result)).toEqual([good.channelId]);
	});

	it('duplicates_and_more_than_max_channels', async () => {
		const first = await channel(GUILD_A, 3);
		const others: Array<ChannelID> = [];
		for (let i = 0; i < UNREAD_COUNT_MAX_CHANNELS + 4; i += 1) others.push((await channel(GUILD_A, 1)).channelId);
		let counted = 0;
		const counting = {
			getChannelStates: (channelIds: ReadonlyArray<ChannelID>) => messages.getChannelStates(channelIds),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				counted += 1;
				return messages.countMessagesAfter(...args);
			},
		};

		const result = await new UnreadCountService(counting, gateway, memberships, channelRows).countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [first.channelId, first.channelId, ...others, first.channelId],
			markers: new Map(),
		});

		expect(counted).toBe(UNREAD_COUNT_MAX_CHANNELS);
		expect(ids(result)).toEqual([first.channelId, ...others.slice(0, UNREAD_COUNT_MAX_CHANNELS - 1)]);
		expect(result[0]).toEqual({
			channelId: first.channelId,
			lastMessageId: null,
			unreadCount: 3,
			unreadThrough: first.ids[2],
		});
	});

	it('no_count_without_read_message_history_and_no_cutoff', async () => {
		const readable = await channel(GUILD_A, 2);
		const noHistory = await channel(GUILD_A, 2);
		const failing = await channel(GUILD_A, 2);
		const notVisible = await channel(GUILD_A, 2, {viewable: false});
		gateway.permissions.set(noHistory.channelId, Permissions.VIEW_CHANNEL);
		gateway.permissions.set(failing.channelId, 'throws');

		const result = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [readable.channelId, noHistory.channelId, failing.channelId, notVisible.channelId],
			markers: new Map(),
		});

		expect(ids(result)).toEqual([readable.channelId]);
		expect(gateway.permissionCalls, 'permissions are asked only for viewable channels').not.toContain(
			notVisible.channelId,
		);
		expect(gateway.guildCalls, 'the community is read once, for its history cutoff').toEqual([GUILD_A]);
	});

	it('without_read_message_history_counts_from_the_history_cutoff', async () => {
		const {channelId, ids: messageIds} = await channel(GUILD_A, 6);
		gateway.permissions.set(channelId, Permissions.VIEW_CHANNEL);
		// Messages at or after the cutoff are readable (`MessageRetrievalService.canAccessMessage`).
		gateway.guilds.set(GUILD_A, {message_history_cutoff: snowflakeToDate(messageIds[3]!).toISOString()});

		const fromStart = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [channelId],
			markers: new Map(),
		});
		expect(fromStart).toEqual([{channelId, lastMessageId: null, unreadCount: 3, unreadThrough: messageIds[5]}]);

		const markerBefore = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [channelId],
			markers: new Map([[channelId, messageIds[0]!]]),
		});
		expect(markerBefore, 'the marker stays the read marker').toEqual([
			{channelId, lastMessageId: messageIds[0], unreadCount: 3, unreadThrough: messageIds[5]},
		]);

		const markerAfter = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [channelId],
			markers: new Map([[channelId, messageIds[4]!]]),
		});
		expect(markerAfter[0]?.unreadCount, 'a marker past the cutoff counts from the marker').toBe(1);
	});

	it('an_age_restricted_channel_is_counted_only_for_a_user_who_may_open_it', async () => {
		const plain = await channel(GUILD_A, 1);
		const restricted = await channel(GUILD_A, 1, {nsfw: true});
		const category = await channel(GUILD_A, 0, {type: ChannelTypes.GUILD_CATEGORY, nsfw: true});
		const inRestrictedCategory = await channel(GUILD_A, 1, {nsfw: null, parentId: category.channelId});
		const inheritsGuild = await channel(GUILD_B, 1, {nsfw: null});
		const overridesGuild = await channel(GUILD_B, 1, {nsfw: false});
		gateway.guilds.set(GUILD_B, {nsfw_level: 3});
		const channelIds = [
			plain.channelId,
			restricted.channelId,
			inRestrictedCategory.channelId,
			inheritsGuild.channelId,
			overridesGuild.channelId,
		];

		const minor = await service().countFor({userId: USER_ID, nsfwAllowed: false, channelIds, markers: new Map()});
		// As `getGuildChannelAuth` since upstream #4530: an age-restricted community restricts every channel in
		// it, even one marked not age-restricted.
		expect(ids(minor)).toEqual([plain.channelId]);

		const adult = await service().countFor({userId: USER_ID, nsfwAllowed: true, channelIds, markers: new Map()});
		expect(ids(adult)).toEqual(channelIds);
	});

	it('the_age_gate_fails_closed', async () => {
		const plain = await channel(GUILD_A, 1);
		const other = await channel(GUILD_B, 1);
		gateway.guilds.set(GUILD_B, 'throws');
		const failingRows = {
			listChannels: async (): Promise<never> => {
				throw new Error('database down');
			},
		};

		const guildFails = await service().countFor({
			userId: USER_ID,
			nsfwAllowed: false,
			channelIds: [plain.channelId, other.channelId],
			markers: new Map(),
		});
		expect(ids(guildFails)).toEqual([plain.channelId]);

		const rowsFail = await new UnreadCountService(messages, gateway, memberships, failingRows).countFor({
			userId: USER_ID,
			nsfwAllowed: false,
			channelIds: [plain.channelId],
			markers: new Map(),
		});
		expect(rowsFail).toEqual([]);
	});
});

describe('UnreadCountService.countForRequest', () => {
	beforeEach(() => {
		executor = new InMemoryCassandraQueryExecutor();
		setCassandraQueryExecutorForTesting(executor);
		clearReadStateChannelMetaCacheForTesting();
		messages = new MessageDataRepository();
		gateway = new FakeGateway();
		memberships = new FakeMemberships();
		channelRows = new ChannelDataRepository();
		for (const guildId of [GUILD_A, GUILD_B, GUILD_C]) memberships.guildIds.add(guildId);
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		clearReadStateChannelMetaCacheForTesting();
	});

	it('answers_at_the_deadline_with_the_channels_counted_by_then', async () => {
		const quick = await channel(GUILD_A, 2);
		const stuck = await channel(GUILD_A, 3);
		const alsoQuick = await channel(GUILD_A, 1);
		const counting = {
			getChannelStates: (channelIds: ReadonlyArray<ChannelID>) => messages.getChannelStates(channelIds),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				if (args[0] === stuck.channelId) return new Promise<never>(() => {});
				return messages.countMessagesAfter(...args);
			},
		};

		const started = Date.now();
		const result = await new UnreadCountService(counting, gateway, memberships, channelRows).countForRequest({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds: [alsoQuick.channelId, stuck.channelId, quick.channelId],
			markers: new Map(),
			budgetMs: 100,
		});

		expect(Date.now() - started).toBeLessThan(1_000);
		expect(ids(result), 'in request order, the stuck channel left out').toEqual([alsoQuick.channelId, quick.channelId]);
	});

	it('no_permission_call_starts_after_the_deadline', async () => {
		const channelIds: Array<ChannelID> = [];
		for (let i = 0; i < 40; i += 1) channelIds.push((await channel(GUILD_A, 1)).channelId);
		let release!: () => void;
		gateway.permissionHold = new Promise<void>((resolve) => {
			release = resolve;
		});

		const started = Date.now();
		const result = await service({viewableTimeoutMs: 10_000}).countForRequest({
			userId: USER_ID,
			nsfwAllowed: true,
			channelIds,
			markers: new Map(),
			budgetMs: 100,
		});
		expect(Date.now() - started, 'the deadline, not the gateway, ends the request').toBeLessThan(1_000);
		expect(result).toEqual([]);
		const startedByDeadline = gateway.permissionCalls.length;
		expect(startedByDeadline).toBeLessThan(channelIds.length);

		release();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(gateway.permissionCalls.length, 'no permission call starts after the deadline').toBe(startedByDeadline);
	});

	it('the_route_counts_under_the_request_budget', async () => {
		const {channelId} = await channel(GUILD_A, 1);
		const countForRequest = vi.fn(async () => []);
		const readStates = {getReadStatesForChannels: async () => []} as unknown as ReadStateService;
		const requests = new ReadStateRequestService(readStates, {countForRequest});

		await requests.unreadCounts({
			user: {id: USER_ID} as Parameters<ReadStateRequestService['unreadCounts']>[0]['user'],
			data: {channel_ids: [channelId]} as Parameters<ReadStateRequestService['unreadCounts']>[0]['data'],
		});

		expect(countForRequest).toHaveBeenCalledTimes(1);
		expect(countForRequest).toHaveBeenCalledWith(expect.objectContaining({budgetMs: UNREAD_COUNT_REQUEST_BUDGET_MS}));
	});
});
