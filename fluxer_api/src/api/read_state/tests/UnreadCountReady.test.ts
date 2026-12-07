// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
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
import {createTestBotAccount} from '@app/api/bot/tests/BotTestUtils';
import {ChannelDataRepository} from '@app/api/channel/repositories/ChannelDataRepository';
import {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {createDmChannel, createFriendship} from '@app/api/channel/tests/ChannelTestUtils';
import {
	deleteOneOrMany,
	setCassandraQueryExecutorForTesting,
	upsertOne,
} from '@app/api/database/CassandraQueryExecution';
import type {ChannelRow} from '@app/api/database/types/ChannelTypes';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import {
	acceptInvite,
	createChannel,
	createChannelInvite,
	createGuild,
	leaveGuild,
} from '@app/api/guild/tests/GuildTestUtils';
import {
	deleteMessage,
	ensureSessionStarted,
	sendMessage,
	updateChannelPermissions,
} from '@app/api/message/tests/MessageTestUtils';
import {ReadState} from '@app/api/models/ReadState';
import {UserGuildSettings} from '@app/api/models/UserGuildSettings';
import {clearReadStateChannelMetaCacheForTesting} from '@app/api/read_state/ReadStateChannelMeta';
import {mapReadStateResponse} from '@app/api/read_state/ReadStateResponseMapper';
import {type UnreadCountEntry, UnreadCountService} from '@app/api/read_state/UnreadCountService';
import {Channels, Messages} from '@app/api/Tables';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {NoopGatewayService} from '@app/api/test/NoopGatewayService';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {ReadStateFlags} from '@fluxer/constants/src/ThreadConstants';
import {UNREAD_COUNT_MAX_CHANNELS} from '@fluxer/constants/src/UnreadCountConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {TIMESTAMP_SHIFT} from '@fluxer/snowflake/src/Snowflake';
import * as BucketUtils from '@fluxer/snowflake/src/SnowflakeBuckets';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const USER_ID = createUserID(1_000n);
const AUTHOR_ID = createUserID(7n);
const GUILD_A = createGuildID(100n);
const GUILD_B = createGuildID(200n);
const GUILD_LEFT = createGuildID(400n);
const BUDGET_MS = 5_000;

/** The tables a count reads; a session that runs no count reads none of them. */
const COUNT_TABLES: ReadonlySet<string> = new Set(['channel_state', 'channel_message_buckets', 'messages']);

/** A snowflake inside the given 10-day bucket, `seq` milliseconds after the bucket starts. */
function idIn(bucket: number, seq: number): bigint {
	return (BigInt(bucket) * BucketUtils.SNOWFLAKE_BUCKET_SIZE_MS + BigInt(seq)) << TIMESTAMP_SHIFT;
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

describe('UnreadCountService.countForSession', () => {
	let messages: MessageDataRepository;
	let nextChannel = 0n;
	let nextMessage = 0;
	let viewable: Map<GuildID, Array<ChannelID>>;

	const gateway = {
		getViewableChannels: async ({guildId}: {guildId: GuildID; userId: UserID}): Promise<Array<ChannelID>> => {
			const channels = viewable.get(guildId);
			if (!channels) throw new Error('Unknown guild');
			return channels;
		},
		getUserPermissions: async (): Promise<bigint> => Permissions.VIEW_CHANNEL | Permissions.READ_MESSAGE_HISTORY,
		getGuildData: async ({guildId}: {guildId: GuildID; userId: UserID}): Promise<GuildResponse> =>
			({id: guildId.toString(), nsfw_level: 0, message_history_cutoff: null}) as GuildResponse,
	};
	const channelRows = new ChannelDataRepository();
	const memberships = {getUserGuildIds: async (): Promise<Array<GuildID>> => [GUILD_A, GUILD_B]};

	interface TestChannel {
		channelId: ChannelID;
		ids: Array<MessageID>;
	}

	/** A channel with `count` messages, newest last; viewable unless said otherwise. */
	async function channel(
		guildId: GuildID | null,
		count: number,
		options: {type?: number; viewable?: boolean} = {},
	): Promise<TestChannel> {
		nextChannel += 1n;
		const channelId = createChannelID(idIn(1, Number(nextChannel)));
		await upsertOne(Channels.upsertAll(channelRow(channelId, guildId, options.type ?? ChannelTypes.GUILD_TEXT)));
		const ids: Array<MessageID> = [];
		for (let i = 0; i < count; i += 1) {
			nextMessage += 1;
			const id = createMessageID(idIn(4, nextMessage));
			await messages.upsertMessage(messageRow(channelId, id), null);
			ids.push(id);
		}
		if (guildId !== null && options.viewable !== false) {
			viewable.set(guildId, [...(viewable.get(guildId) ?? []), channelId]);
		}
		return {channelId, ids};
	}

	function readState(channelId: ChannelID, marker: MessageID | null, extra: {flags?: number; guildId?: GuildID} = {}) {
		return new ReadState({
			user_id: USER_ID,
			channel_id: channelId,
			message_id: marker,
			mention_count: 0,
			last_pin_timestamp: null,
			...(extra.guildId !== undefined ? {flags: extra.flags ?? null, guild_id: extra.guildId} : {}),
		});
	}

	function guildSettings(
		guildId: GuildID,
		mute: {muted?: boolean; until?: Date | null; channels?: Map<ChannelID, Date | null>},
	): UserGuildSettings {
		const muteConfig = (until: Date | null | undefined) =>
			until === undefined ? null : {end_time: until, selected_time_window: null};
		return new UserGuildSettings({
			user_id: USER_ID,
			guild_id: guildId,
			message_notifications: null,
			muted: mute.muted ?? false,
			mute_config: muteConfig(mute.until),
			mobile_push: false,
			suppress_everyone: false,
			suppress_roles: false,
			hide_muted_channels: false,
			channel_overrides: mute.channels
				? new Map(
						[...mute.channels].map(([channelId, until]) => [
							channelId,
							{
								collapsed: false,
								message_notifications: null,
								muted: true,
								mute_config: muteConfig(until),
								unread_badges: null,
							},
						]),
					)
				: null,
			unread_badges: null,
			version: 1,
		});
	}

	function service(repository: ConstructorParameters<typeof UnreadCountService>[0] = messages) {
		return new UnreadCountService(repository, gateway, memberships, channelRows);
	}

	async function countForSession(
		readStates: Array<ReadState>,
		options: {
			settings?: Array<UserGuildSettings>;
			repository?: ConstructorParameters<typeof UnreadCountService>[0];
		} = {},
	): Promise<Map<ChannelID, UnreadCountEntry>> {
		return service(options.repository).countForSession({
			userId: USER_ID,
			readStates,
			guildIds: [GUILD_A, GUILD_B],
			guildSettings: options.settings ?? [],
			nsfwAllowed: true,
			budgetMs: BUDGET_MS,
		});
	}

	beforeEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		clearReadStateChannelMetaCacheForTesting();
		messages = new MessageDataRepository();
		viewable = new Map();
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		clearReadStateChannelMetaCacheForTesting();
	});

	it('counts_the_unread_rows_from_their_markers', async () => {
		const a = await channel(GUILD_A, 5);
		const b = await channel(GUILD_B, 2);

		const counts = await countForSession([readState(a.channelId, a.ids[1]!), readState(b.channelId, null)]);

		expect(counts.get(a.channelId)).toEqual({
			channelId: a.channelId,
			lastMessageId: a.ids[1],
			unreadCount: 3,
			unreadThrough: a.ids[4],
		});
		expect(counts.get(b.channelId)).toMatchObject({unreadCount: 2, unreadThrough: b.ids[1]});
	});

	it('rows_that_are_read_are_not_counted', async () => {
		const read = await channel(GUILD_A, 3);
		const empty = await channel(GUILD_A, 0);
		let counted = 0;
		const repository = {
			getChannelStates: (ids: ReadonlyArray<ChannelID>) => messages.getChannelStates(ids),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				counted += 1;
				return messages.countMessagesAfter(...args);
			},
		};

		const counts = await countForSession([readState(read.channelId, read.ids[2]!), readState(empty.channelId, null)], {
			repository,
		});

		expect(counts.size).toBe(0);
		expect(counted, 'a read channel is not counted at all').toBe(0);
	});

	it('a_row_with_a_deleted_newest_message_carries_zero', async () => {
		const c = await channel(GUILD_A, 3);
		const newest = c.ids[2]!;
		// The message row goes; the channel state still names it as the newest.
		await deleteOneOrMany(
			Messages.deleteByPk({channel_id: c.channelId, bucket: BucketUtils.makeBucket(newest), message_id: newest}),
		);
		await deleteOneOrMany(
			Messages.deleteByPk({channel_id: c.channelId, bucket: BucketUtils.makeBucket(c.ids[1]!), message_id: c.ids[1]!}),
		);

		const counts = await countForSession([readState(c.channelId, c.ids[0]!)]);

		expect(counts.get(c.channelId)).toEqual({
			channelId: c.channelId,
			lastMessageId: c.ids[0],
			unreadCount: 0,
			unreadThrough: newest,
		});
	});

	it('ready_counts_only_viewable_community_channels', async () => {
		const visible = await channel(GUILD_A, 2);
		const hidden = await channel(GUILD_A, 2, {viewable: false});
		const left = await channel(GUILD_LEFT, 2);
		const dm = await channel(null, 2, {type: ChannelTypes.DM});
		const thread = await channel(GUILD_A, 2, {type: ChannelTypes.PUBLIC_THREAD});

		const counts = await countForSession([
			readState(visible.channelId, null),
			readState(hidden.channelId, null),
			readState(left.channelId, null),
			readState(dm.channelId, null),
			readState(thread.channelId, null, {
				guildId: GUILD_A,
				flags: ReadStateFlags.IS_GUILD_CHANNEL | ReadStateFlags.IS_THREAD,
			}),
		]);

		expect([...counts.keys()]).toEqual([visible.channelId]);
	});

	it('muted_rows_are_not_counted', async () => {
		const future = new Date(Date.now() + 3_600_000);
		const plain = await channel(GUILD_A, 1);
		const mutedChannel = await channel(GUILD_A, 1);
		const mutedUntilLater = await channel(GUILD_A, 1);
		const ofMutedGuild = await channel(GUILD_B, 1);

		const counts = await countForSession(
			[plain, mutedChannel, mutedUntilLater, ofMutedGuild].map((c) => readState(c.channelId, null)),
			{
				settings: [
					guildSettings(GUILD_A, {
						channels: new Map([
							[mutedChannel.channelId, null],
							[mutedUntilLater.channelId, future],
						]),
					}),
					guildSettings(GUILD_B, {muted: true, until: null}),
				],
			},
		);

		expect([...counts.keys()]).toEqual([plain.channelId]);
	});

	it('an_expired_mute_is_counted', async () => {
		const past = new Date(Date.now() - 60_000);
		const channelMuteExpired = await channel(GUILD_A, 1);
		const guildMuteExpired = await channel(GUILD_B, 1);

		const counts = await countForSession(
			[readState(channelMuteExpired.channelId, null), readState(guildMuteExpired.channelId, null)],
			{
				settings: [
					guildSettings(GUILD_A, {channels: new Map([[channelMuteExpired.channelId, past]])}),
					guildSettings(GUILD_B, {muted: true, until: past}),
				],
			},
		);

		expect(new Set(counts.keys())).toEqual(new Set([channelMuteExpired.channelId, guildMuteExpired.channelId]));
	});

	it('at_most_max_channels_newest_first', async () => {
		const channels: Array<TestChannel> = [];
		for (let i = 0; i < UNREAD_COUNT_MAX_CHANNELS + 30; i += 1) channels.push(await channel(GUILD_A, 1));
		// Activity order differs from creation order: every third channel gets one more, newer message.
		for (let i = 0; i < channels.length; i += 3) {
			nextMessage += 1;
			const id = createMessageID(idIn(4, nextMessage));
			await messages.upsertMessage(messageRow(channels[i]!.channelId, id), null);
			channels[i]!.ids.push(id);
		}
		const counted: Array<ChannelID> = [];
		const repository = {
			getChannelStates: (ids: ReadonlyArray<ChannelID>) => messages.getChannelStates(ids),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				counted.push(args[0]);
				return messages.countMessagesAfter(...args);
			},
		};

		const counts = await countForSession(
			channels.map((c) => readState(c.channelId, null)),
			{repository},
		);

		const newest = [...channels]
			.sort((x, y) => (x.ids.at(-1)! > y.ids.at(-1)! ? -1 : 1))
			.slice(0, UNREAD_COUNT_MAX_CHANNELS)
			.map((c) => c.channelId);
		expect(counted).toHaveLength(UNREAD_COUNT_MAX_CHANNELS);
		expect(new Set(counts.keys())).toEqual(new Set(newest));
		expect(counted, 'the newest activity is counted first').toEqual(newest);
	});

	it('rows_that_cannot_be_counted_take_no_slot', async () => {
		// Older community rows, all unread, as many as READY counts.
		const community: Array<TestChannel> = [];
		for (let i = 0; i < UNREAD_COUNT_MAX_CHANNELS; i += 1) community.push(await channel(GUILD_A, 1));
		// Newer rows that can never be counted: DMs and group DMs, and channels of a community the user left, stamped
		// with it or not. Before the fix they took the newest slots and pushed community channels out.
		const stale: Array<TestChannel> = [];
		for (let i = 0; i < 5; i += 1) stale.push(await channel(null, 1, {type: ChannelTypes.DM}));
		for (let i = 0; i < 5; i += 1) stale.push(await channel(null, 1, {type: ChannelTypes.GROUP_DM}));
		const leftRows: Array<ReadState> = [];
		for (let i = 0; i < 10; i += 1) {
			const left = await channel(GUILD_LEFT, 1);
			stale.push(left);
			leftRows.push(
				i % 2 === 0
					? readState(left.channelId, null, {guildId: GUILD_LEFT, flags: ReadStateFlags.IS_GUILD_CHANNEL})
					: readState(left.channelId, null),
			);
		}
		const counted: Array<ChannelID> = [];
		const repository = {
			getChannelStates: (ids: ReadonlyArray<ChannelID>) => messages.getChannelStates(ids),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				counted.push(args[0]);
				return messages.countMessagesAfter(...args);
			},
		};

		const counts = await countForSession(
			[
				...community.map((c) => readState(c.channelId, null)),
				...stale.slice(0, 10).map((c) => readState(c.channelId, null)),
				...leftRows,
			],
			{repository},
		);

		expect(new Set(counts.keys())).toEqual(new Set(community.map((c) => c.channelId)));
		expect(counted).toHaveLength(UNREAD_COUNT_MAX_CHANNELS);
	});

	it('a_failing_count_leaves_out_its_channel_and_a_failing_read_leaves_out_all', async () => {
		const good = await channel(GUILD_A, 2);
		const bad = await channel(GUILD_A, 2);
		const rows = [readState(good.channelId, null), readState(bad.channelId, null)];

		const oneFails = await countForSession(rows, {
			repository: {
				getChannelStates: (ids) => messages.getChannelStates(ids),
				countMessagesAfter: async (...args) => {
					if (args[0] === bad.channelId) throw new Error('database down');
					return messages.countMessagesAfter(...args);
				},
			},
		});
		expect([...oneFails.keys()]).toEqual([good.channelId]);

		const statesFail = await countForSession(rows, {
			repository: {
				getChannelStates: async () => {
					throw new Error('database down');
				},
				countMessagesAfter: (...args) => messages.countMessagesAfter(...args),
			},
		});
		expect(statesFail.size).toBe(0);
	});

	it('the_budget_returns_the_counts_finished_so_far', async () => {
		const fast = await channel(GUILD_A, 2);
		const slow = await channel(GUILD_A, 2);
		const repository = {
			getChannelStates: (ids: ReadonlyArray<ChannelID>) => messages.getChannelStates(ids),
			countMessagesAfter: async (...args: Parameters<MessageDataRepository['countMessagesAfter']>) => {
				if (args[0] === slow.channelId) return new Promise<never>(() => {});
				return messages.countMessagesAfter(...args);
			},
		};

		const started = Date.now();
		const counts = await service(repository).countForSession({
			userId: USER_ID,
			readStates: [readState(slow.channelId, null), readState(fast.channelId, null)],
			guildIds: [GUILD_A],
			guildSettings: [],
			nsfwAllowed: true,
			budgetMs: 50,
		});

		expect(Date.now() - started).toBeLessThan(1_000);
		expect([...counts.keys()]).toEqual([fast.channelId]);
	});

	it('mapper_output_is_unchanged_without_an_entry', () => {
		const channelId = createChannelID(idIn(1, 1));
		const marker = createMessageID(idIn(4, 1));
		const plain = new ReadState({
			user_id: USER_ID,
			channel_id: channelId,
			message_id: marker,
			mention_count: 2,
			last_pin_timestamp: new Date(0),
		});
		const marked = new ReadState({
			user_id: USER_ID,
			channel_id: channelId,
			message_id: null,
			mention_count: 0,
			last_pin_timestamp: null,
			flags: ReadStateFlags.IS_GUILD_CHANNEL,
			guild_id: GUILD_A,
		});

		for (const row of [plain, marked]) {
			expect(JSON.stringify(mapReadStateResponse(row, undefined))).toBe(JSON.stringify(mapReadStateResponse(row)));
		}
		expect(JSON.stringify(mapReadStateResponse(plain))).toBe(
			JSON.stringify({
				id: channelId.toString(),
				mention_count: 2,
				last_message_id: marker.toString(),
				last_pin_timestamp: new Date(0).toISOString(),
				version: '0',
			}),
		);
		const through = createMessageID(idIn(4, 9));
		expect(
			mapReadStateResponse(plain, {channelId, lastMessageId: marker, unreadCount: 7, unreadThrough: through}),
		).toMatchObject({unread_count: 7, unread_through: through.toString()});
	});
});

interface ReadStateWire {
	id: string;
	mention_count: number;
	last_message_id: string | null;
	unread_count?: number;
	unread_through?: string;
}

interface SessionData {
	read_states: Array<ReadStateWire>;
}

describe("READY's read states", () => {
	let harness: ApiTestHarness;
	let executor: InMemoryCassandraQueryExecutor;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		executor = new InMemoryCassandraQueryExecutor();
		setCassandraQueryExecutorForTesting(executor);
		clearReadStateChannelMetaCacheForTesting();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await harness.shutdown();
	});

	async function session(token: string, capable: boolean): Promise<SessionData> {
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({
				type: 'session',
				token,
				version: 1,
				ip: '127.0.0.1',
				...(capable ? {unread_counts_capable: true} : {}),
			})
			.expect(200)
			.execute();
		return response.data;
	}

	async function ack(token: string, channelId: string, messageId: string): Promise<void> {
		await createBuilder(harness, token)
			.post(`/channels/${channelId}/messages/${messageId}/ack`)
			.body({})
			.expect(204)
			.execute();
	}

	function row(data: SessionData, channelId: string): ReadStateWire | undefined {
		return data.read_states.find((readState) => readState.id === channelId);
	}

	/** An owner and a member of one community; the member read `general` up to its first message. */
	async function setup(): Promise<{
		owner: TestAccount;
		member: TestAccount;
		guildId: string;
		general: string;
		marker: string;
	}> {
		const owner = await createTestAccount(harness);
		const member = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'counts');
		const general = await createChannel(harness, owner.token, guild.id, 'general');
		const invite = await createChannelInvite(harness, owner.token, general.id);
		await acceptInvite(harness, member.token, invite.code);
		await ensureSessionStarted(harness, owner.token);
		await ensureSessionStarted(harness, member.token);
		const first = await sendMessage(harness, owner.token, general.id, 'first');
		await ack(member.token, general.id, first.id);
		return {owner, member, guildId: guild.id, general: general.id, marker: first.id};
	}

	it('ready_rows_carry_the_count_and_the_horizon', async () => {
		const s = await setup();
		await sendMessage(harness, s.owner.token, s.general, 'two');
		await sendMessage(harness, s.owner.token, s.general, 'three');
		const newest = await sendMessage(harness, s.owner.token, s.general, 'four');

		const data = await session(s.member.token, true);

		expect(row(data, s.general)).toMatchObject({
			last_message_id: s.marker,
			unread_count: 3,
			unread_through: newest.id,
		});
	});

	it('rows_that_are_read_carry_no_count', async () => {
		const s = await setup();
		const data = await session(s.member.token, true);
		const general = row(data, s.general);
		expect(general).toMatchObject({last_message_id: s.marker});
		expect(general).not.toHaveProperty('unread_count');
		expect(general).not.toHaveProperty('unread_through');
	});

	it('a_row_with_a_deleted_newest_message_carries_no_number', async () => {
		const s = await setup();
		const gone = await sendMessage(harness, s.owner.token, s.general, 'gone');
		await deleteMessage(harness, s.owner.token, s.general, gone.id);

		const general = row(await session(s.member.token, true), s.general);

		// Deleting the newest message moves the channel state back to the marker: the row is read, so not counted.
		// (A channel state still naming a deleted message counts zero: see countForSession's test of the same name.)
		expect(general).toMatchObject({last_message_id: s.marker});
		expect(general).not.toHaveProperty('unread_count');
	});

	it('ready_counts_only_viewable_community_channels', async () => {
		const s = await setup();
		await sendMessage(harness, s.owner.token, s.general, 'unread');
		const hidden = await createChannel(harness, s.owner.token, s.guildId, 'hidden');
		const hiddenFirst = await sendMessage(harness, s.owner.token, hidden.id, 'one');
		await ack(s.member.token, hidden.id, hiddenFirst.id);
		await sendMessage(harness, s.owner.token, hidden.id, 'two');
		await updateChannelPermissions(harness, s.owner.token, hidden.id, s.member.userId, {
			type: 1,
			deny: Permissions.VIEW_CHANNEL.toString(),
		});

		const other = await createGuild(harness, s.owner.token, 'left');
		const otherChannel = await createChannel(harness, s.owner.token, other.id, 'chat');
		const invite = await createChannelInvite(harness, s.owner.token, otherChannel.id);
		await acceptInvite(harness, s.member.token, invite.code);
		const leftFirst = await sendMessage(harness, s.owner.token, otherChannel.id, 'one');
		await ack(s.member.token, otherChannel.id, leftFirst.id);
		await sendMessage(harness, s.owner.token, otherChannel.id, 'two');
		await leaveGuild(harness, s.member.token, other.id);

		await createFriendship(harness, s.owner, s.member);
		const dm = await createDmChannel(harness, s.owner.token, s.member.userId);
		const dmFirst = await sendMessage(harness, s.owner.token, dm.id, 'one');
		await ack(s.member.token, dm.id, dmFirst.id);
		await sendMessage(harness, s.owner.token, dm.id, 'two');

		const data = await session(s.member.token, true);

		expect(row(data, s.general)).toMatchObject({unread_count: 1});
		for (const [channelId, marker] of [
			[hidden.id, hiddenFirst.id],
			[otherChannel.id, leftFirst.id],
			[dm.id, dmFirst.id],
		] as const) {
			const readState = row(data, channelId);
			expect(readState, `the row of ${channelId} is still sent`).toMatchObject({
				last_message_id: marker,
				mention_count: expect.any(Number),
			});
			expect(readState).not.toHaveProperty('unread_count');
			expect(readState).not.toHaveProperty('unread_through');
		}
	});

	it('session_without_the_flag_runs_no_count_query', async () => {
		const s = await setup();
		await sendMessage(harness, s.owner.token, s.general, 'unread');
		const countForSession = vi.spyOn(UnreadCountService.prototype, 'countForSession');
		const viewableChannels = vi.spyOn(NoopGatewayService.prototype, 'getViewableChannels');

		const start = executor.executed.length;
		const data = await session(s.member.token, false);
		const tables = executor.executed.slice(start).map((meta) => meta.table.name);

		expect(tables.filter((table) => COUNT_TABLES.has(table))).toEqual([]);
		expect(countForSession).not.toHaveBeenCalled();
		expect(viewableChannels).not.toHaveBeenCalled();
		for (const readState of data.read_states) {
			expect(readState).not.toHaveProperty('unread_count');
			expect(readState).not.toHaveProperty('unread_through');
		}

		// The same session with the flag does count: the spies above see it.
		await session(s.member.token, true);
		expect(countForSession).toHaveBeenCalledTimes(1);

		const bot = await createTestBotAccount(harness);
		countForSession.mockClear();
		const botStart = executor.executed.length;
		await session(`Bot ${bot.botToken}`, true);
		const botTables = executor.executed.slice(botStart).map((meta) => meta.table.name);
		expect(
			botTables.filter((table) => COUNT_TABLES.has(table)),
			'a bot with the flag counts nothing',
		).toEqual([]);
		expect(countForSession).not.toHaveBeenCalled();
	});

	it('ready_survives_a_failing_count', async () => {
		const s = await setup();
		await sendMessage(harness, s.owner.token, s.general, 'unread');
		const second = await createChannel(harness, s.owner.token, s.guildId, 'second');
		const secondFirst = await sendMessage(harness, s.owner.token, second.id, 'one');
		await ack(s.member.token, second.id, secondFirst.id);
		await sendMessage(harness, s.owner.token, second.id, 'two');
		await sendMessage(harness, s.owner.token, second.id, 'three');
		const baseline = await session(s.member.token, false);

		const original = MessageDataRepository.prototype.countMessagesAfter;
		const failing = vi.spyOn(MessageDataRepository.prototype, 'countMessagesAfter').mockImplementation(async function (
			this: MessageDataRepository,
			...args
		) {
			if (args[0].toString() === s.general) throw new Error('database down');
			return original.apply(this, args);
		});
		const oneFails = await session(s.member.token, true);
		expect(row(oneFails, s.general)).toEqual(row(baseline, s.general));
		expect(row(oneFails, second.id)).toMatchObject({unread_count: 2});

		failing.mockRejectedValue(new Error('database down'));
		const allFail = await session(s.member.token, true);
		expect(allFail.read_states).toEqual(baseline.read_states);

		vi.spyOn(UnreadCountService.prototype, 'countForSession').mockRejectedValue(new Error('should not happen'));
		const serviceFails = await session(s.member.token, true);
		expect(serviceFails.read_states).toEqual(baseline.read_states);
	});

	it('ready_count_respects_the_budget', async () => {
		const s = await setup();
		await sendMessage(harness, s.owner.token, s.general, 'unread');
		const baseline = await session(s.member.token, false);
		vi.spyOn(MessageDataRepository.prototype, 'countMessagesAfter').mockReturnValue(new Promise<never>(() => {}));
		const original = UnreadCountService.prototype.countForSession;
		vi.spyOn(UnreadCountService.prototype, 'countForSession').mockImplementation(function (
			this: UnreadCountService,
			params,
		) {
			return original.call(this, {...params, budgetMs: 50});
		});

		const started = Date.now();
		const data = await session(s.member.token, true);

		expect(Date.now() - started).toBeLessThan(1_000);
		expect(data.read_states).toEqual(baseline.read_states);
	});
});
