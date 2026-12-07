// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createTestBotAccount} from '@app/api/bot/tests/BotTestUtils';
import {createDmChannel, createPermissionOverwrite} from '@app/api/channel/tests/ChannelTestUtils';
import {threadsRequest} from '@app/api/channel/tests/ThreadTestUtils';
import {clearChannelThreadsTaintCacheForTesting} from '@app/api/experiment/ChannelThreadsGate';
import {
	acceptInvite,
	createChannel,
	createChannelInvite,
	createGuild,
	leaveGuild,
	updateGuild,
} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted, sendMessage} from '@app/api/message/tests/MessageTestUtils';
import {clearReadStateChannelMetaCacheForTesting} from '@app/api/read_state/ReadStateChannelMeta';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import type {ThreadChannelResponse} from '@fluxer/schema/src/domains/channel/ThreadRequestSchemas';
import {extractTimestamp} from '@fluxer/snowflake/src/SnowflakeUtils';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

interface UnreadCountWire {
	channel_id: string;
	last_message_id: string | null;
	unread_count: number;
	unread_through: string | null;
}

interface UnreadCountsWire {
	unread_counts: Array<UnreadCountWire>;
}

const ROUTE = '/read-states/unread-counts';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const OPENAPI_DOCUMENT = path.resolve(THIS_DIR, '../../openapi/openapi.json');
/** A snowflake no channel of the harness has. */
const UNKNOWN_CHANNEL_ID = '1234567890123456789';

describe('POST /read-states/unread-counts', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearChannelThreadsTaintCacheForTesting();
		clearReadStateChannelMetaCacheForTesting();
	});

	afterAll(async () => {
		clearChannelThreadsTaintCacheForTesting();
		await harness.shutdown();
	});

	/** Two users of one community, and a text channel created after the member joined (so it holds no join message). */
	async function community() {
		const owner = await createTestAccount(harness);
		const member = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'unread counts');
		const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
		await ensureSessionStarted(harness, owner.token);
		await ensureSessionStarted(harness, member.token);
		const channel = await createChannel(harness, owner.token, guild.id, 'general');
		return {owner, member, guildId: guild.id, channelId: channel.id};
	}

	async function post(account: TestAccount, channelIds: Array<string>): Promise<UnreadCountsWire> {
		return createBuilder<UnreadCountsWire>(harness, account.token)
			.post(ROUTE)
			.body({channel_ids: channelIds})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function send(account: TestAccount, channelId: string, count: number): Promise<Array<string>> {
		const ids: Array<string> = [];
		for (let index = 0; index < count; index += 1) {
			ids.push((await sendMessage(harness, account.token, channelId, `message ${index}`)).id);
		}
		return ids;
	}

	async function ack(account: TestAccount, channelId: string, messageId: string, manual = false): Promise<void> {
		await createBuilder(harness, account.token)
			.post('/read-states/ack')
			.body({read_states: [{channel_id: channelId, message_id: messageId, ...(manual ? {manual: true} : {})}]})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function sessionReadStates(account: TestAccount): Promise<Array<{id: string}>> {
		const response = await createBuilder<{data: {read_states: Array<{id: string}>}}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1'})
			.expect(HTTP_STATUS.OK)
			.execute();
		return response.data.read_states;
	}

	it('answers_the_count_the_marker_and_the_horizon', async () => {
		const s = await community();
		const ids = await send(s.owner, s.channelId, 3);
		await ack(s.member, s.channelId, ids[0]!);

		expect(await post(s.member, [s.channelId])).toEqual({
			unread_counts: [{channel_id: s.channelId, last_message_id: ids[0], unread_count: 2, unread_through: ids[2]}],
		});
	});

	it('a_channel_never_read_counts_from_its_start', async () => {
		const s = await community();
		const ids = await send(s.owner, s.channelId, 3);

		expect(await post(s.member, [s.channelId])).toEqual({
			unread_counts: [{channel_id: s.channelId, last_message_id: null, unread_count: 3, unread_through: ids[2]}],
		});
	});

	it('after_an_ack_the_count_is_zero', async () => {
		const s = await community();
		const ids = await send(s.owner, s.channelId, 3);
		await ack(s.member, s.channelId, ids[2]!);

		expect(await post(s.member, [s.channelId])).toEqual({
			unread_counts: [{channel_id: s.channelId, last_message_id: ids[2], unread_count: 0, unread_through: ids[2]}],
		});
	});

	it('after_a_manual_ack_the_count_is_the_messages_after_it', async () => {
		const s = await community();
		const ids = await send(s.owner, s.channelId, 4);
		await ack(s.member, s.channelId, ids[3]!);
		await ack(s.member, s.channelId, ids[1]!, true);

		expect(await post(s.member, [s.channelId])).toEqual({
			unread_counts: [{channel_id: s.channelId, last_message_id: ids[1], unread_count: 2, unread_through: ids[3]}],
		});
	});

	it('answers_in_request_order_and_counts_a_duplicate_once', async () => {
		const s = await community();
		const second = await createChannel(harness, s.owner.token, s.guildId, 'second');
		await send(s.owner, s.channelId, 1);
		await send(s.owner, second.id, 2);

		const answer = await post(s.member, [second.id, s.channelId, second.id]);
		expect(answer.unread_counts.map((entry) => [entry.channel_id, entry.unread_count])).toEqual([
			[second.id, 2],
			[s.channelId, 1],
		]);
	});

	it('route_is_silent_about_unknown_and_forbidden_channels', async () => {
		const s = await community();
		await send(s.owner, s.channelId, 1);

		const hidden = await createChannel(harness, s.owner.token, s.guildId, 'hidden');
		await send(s.owner, hidden.id, 1);
		await createPermissionOverwrite(harness, s.owner.token, hidden.id, s.member.userId, {
			type: 1,
			allow: '0',
			deny: Permissions.VIEW_CHANNEL.toString(),
		});

		const other = await createGuild(harness, s.owner.token, 'left behind');
		const otherInvite = await createChannelInvite(harness, s.owner.token, other.system_channel_id!);
		await acceptInvite(harness, s.member.token, otherInvite.code);
		const leftChannel = await createChannel(harness, s.owner.token, other.id, 'left');
		await send(s.owner, leftChannel.id, 1);
		expect((await post(s.member, [leftChannel.id])).unread_counts).toHaveLength(1);
		await leaveGuild(harness, s.member.token, other.id);

		const dm = await createDmChannel(harness, s.member.token, s.owner.userId);
		await send(s.owner, dm.id, 1);

		const thread = await threadsRequest<ThreadChannelResponse>(harness, s.owner.token)
			.post(`/channels/${s.channelId}/threads`)
			.body({name: 'topic', type: ChannelTypes.PUBLIC_THREAD})
			.expect(HTTP_STATUS.CREATED)
			.execute();
		await threadsRequest(harness, s.owner.token)
			.post(`/channels/${thread.id}/messages`)
			.body({content: 'in the thread'})
			.expect(HTTP_STATUS.OK)
			.execute();

		const answer = await post(s.member, [UNKNOWN_CHANNEL_ID, hidden.id, leftChannel.id, dm.id, thread.id, s.channelId]);
		expect(answer.unread_counts.map((entry) => entry.channel_id)).toEqual([s.channelId]);

		const unknown = await createBuilder(harness, s.member.token)
			.post(ROUTE)
			.body({channel_ids: [UNKNOWN_CHANNEL_ID]})
			.executeRaw();
		const forbidden = await createBuilder(harness, s.member.token)
			.post(ROUTE)
			.body({channel_ids: [hidden.id]})
			.executeRaw();
		expect(unknown.response.status).toBe(HTTP_STATUS.OK);
		expect(forbidden.response.status).toBe(unknown.response.status);
		expect(forbidden.text).toBe(unknown.text);
		expect(unknown.json).toEqual({unread_counts: []});
	});

	it('refuses_0_and_101_ids', async () => {
		const s = await community();
		for (const channelIds of [[], Array.from({length: 101}, (_, index) => (10_000n + BigInt(index)).toString())]) {
			await createBuilder(harness, s.member.token)
				.post(ROUTE)
				.body({channel_ids: channelIds})
				.expect(HTTP_STATUS.BAD_REQUEST)
				.execute();
		}
		await createBuilder(harness, s.member.token)
			.post(ROUTE)
			.body({channel_ids: ['not a snowflake']})
			.expect(HTTP_STATUS.BAD_REQUEST)
			.execute();
	});

	it('bots_are_refused', async () => {
		const s = await community();
		const bot = await createTestBotAccount(harness);
		await createBuilder(harness, `Bot ${bot.botToken}`)
			.post(ROUTE)
			.body({channel_ids: [s.channelId]})
			.expect(HTTP_STATUS.FORBIDDEN)
			.execute();
	});

	it('requires_a_login', async () => {
		await createBuilder(harness, '')
			.post(ROUTE)
			.body({channel_ids: [UNKNOWN_CHANNEL_ID]})
			.expect(HTTP_STATUS.UNAUTHORIZED)
			.execute();
	});

	it('the_route_writes_nothing', async () => {
		const s = await community();
		await send(s.owner, s.channelId, 2);
		expect((await sessionReadStates(s.member)).some((readState) => readState.id === s.channelId)).toBe(false);

		await post(s.member, [s.channelId]);
		await post(s.member, [s.channelId]);

		expect((await sessionReadStates(s.member)).some((readState) => readState.id === s.channelId)).toBe(false);
		expect((await post(s.member, [s.channelId])).unread_counts[0]).toMatchObject({
			last_message_id: null,
			unread_count: 2,
		});
	});

	it('counts_only_the_messages_a_message_read_allows', async () => {
		const s = await community();
		const ids = await send(s.owner, s.channelId, 4);
		await createPermissionOverwrite(harness, s.owner.token, s.channelId, s.member.userId, {
			type: 1,
			allow: Permissions.VIEW_CHANNEL.toString(),
			deny: Permissions.READ_MESSAGE_HISTORY.toString(),
		});

		// Viewable but without Read Message History and no history cutoff: no message can be read
		// (`MessageRetrievalService.canAccessMessage`), so no count.
		expect((await post(s.member, [s.channelId])).unread_counts).toEqual([]);
		expect((await post(s.owner, [s.channelId])).unread_counts).toHaveLength(1);

		// With a cutoff, the messages whose time is at or after it can be read, and only they are counted.
		const cutoff = extractTimestamp(ids[2]!);
		await updateGuild(harness, s.owner.token, s.guildId, {message_history_cutoff: new Date(cutoff).toISOString()});
		const readable = ids.filter((id) => extractTimestamp(id) >= cutoff);
		expect((await post(s.member, [s.channelId])).unread_counts).toEqual([
			{channel_id: s.channelId, last_message_id: null, unread_count: readable.length, unread_through: ids[3]},
		]);
	});

	it('every_spec_route_is_in_openapi', () => {
		const document = JSON.parse(fs.readFileSync(OPENAPI_DOCUMENT, 'utf8')) as {
			paths: Record<string, Record<string, {operationId?: string}>>;
		};
		const operation = document.paths[ROUTE]?.post;
		expect(operation?.operationId).toBe('get_unread_counts');
	});
});
