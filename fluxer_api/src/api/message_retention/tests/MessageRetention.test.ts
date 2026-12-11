// SPDX-License-Identifier: AGPL-3.0-or-later

import type {TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createChannelID, createGuildID} from '@app/api/BrandedTypes';
import {ChannelRepository} from '@app/api/channel/ChannelRepository';
import {ChannelDataRepository} from '@app/api/channel/repositories/ChannelDataRepository';
import {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {
	createChannel,
	pinMessage,
	sendChannelMessage,
	setupTestGuildWithMembers,
} from '@app/api/channel/tests/ChannelTestUtils';
import {threadsRequest} from '@app/api/channel/tests/ThreadTestUtils';
import {upsertOne} from '@app/api/database/CassandraQueryExecution';
import {clearChannelThreadsTaintCacheForTesting} from '@app/api/experiment/ChannelThreadsGate';
import {messageRetentionIndex} from '@app/api/message_retention/MessageRetentionIndex';
import type {MessageRetentionDeps} from '@app/api/message_retention/MessageRetentionService';
import {getGatewayService, getSnowflakeService, setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {ThreadState as ThreadStateTable} from '@app/api/Tables';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import type {MockSnowflakeService} from '@app/api/test/mocks/MockSnowflakeService';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {createMessageRetentionService} from '@app/api/worker/tasks/ApplyMessageRetention';
import {clearWorkerDependencies, getWorkerDependencies, setWorkerDependencies} from '@app/api/worker/WorkerContext';
import {initializeWorkerDependencies} from '@app/api/worker/WorkerDependencies';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import {GuildFeatures} from '@fluxer/constants/src/GuildConstants';
import {MESSAGE_RETENTION_LIMITS} from '@fluxer/constants/src/MessageRetentionConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import type {ChannelResponse} from '@fluxer/schema/src/domains/channel/ChannelSchemas';
import type {StartForumThreadResponse} from '@fluxer/schema/src/domains/channel/ForumRequestSchemas';
import type {ThreadChannelResponse} from '@fluxer/schema/src/domains/channel/ThreadRequestSchemas';
import type {GuildAuditLogListResponse} from '@fluxer/schema/src/domains/guild/GuildAuditLogSchemas';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import type {MessageResponse} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const DAY = 86_400;
const DAY_MS = DAY * 1000;
const channelRepository = new ChannelRepository();

describe('message retention', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	beforeEach(async () => {
		await harness.reset();
		clearChannelThreadsTaintCacheForTesting();
		setInjectedWorkerService(new NoopWorkerService());
		setWorkerDependencies(await initializeWorkerDependencies(getSnowflakeService()));
		snowflakes().configure({startTimestampMs: Date.now()});
	});
	afterAll(async () => {
		clearWorkerDependencies();
		setInjectedWorkerService(undefined);
		clearChannelThreadsTaintCacheForTesting();
		await harness?.shutdown();
	});

	function snowflakes(): MockSnowflakeService {
		return getSnowflakeService() as unknown as MockSnowflakeService;
	}

	/** Everything created inside `fn` gets ids (and so ages) of `daysAgo` days ago. */
	async function backdated<T>(daysAgo: number, fn: () => Promise<T>): Promise<T> {
		snowflakes().configure({startTimestampMs: Date.now() - daysAgo * DAY_MS});
		try {
			return await fn();
		} finally {
			snowflakes().configure({startTimestampMs: Date.now()});
		}
	}

	/** Thread state keeps the real creation time; a test that backdates ids backdates it too. */
	async function backdateThreadCreation(threadId: string, daysAgo: number): Promise<void> {
		const state = await channelRepository.threads.getState(createChannelID(BigInt(threadId)));
		if (!state) throw new Error(`no thread state for ${threadId}`);
		await upsertOne(
			ThreadStateTable.upsertAll({...state.toRow(), created_at: new Date(Date.now() - daysAgo * DAY_MS)}),
		);
	}

	function patchGuild(token: string, guildId: string, body: Record<string, unknown>) {
		return createBuilder<GuildResponse>(harness, token).patch(`/guilds/${guildId}`).body(body);
	}

	function patchChannel(token: string, channelId: string, body: Record<string, unknown>) {
		return threadsRequest<ChannelResponse>(harness, token).patch(`/channels/${channelId}`).body(body);
	}

	async function expectInvalid(request: {executeRaw(): Promise<{response: Response; json: unknown}>}, path: string) {
		const {response, json} = await request.executeRaw();
		expect(response.status, JSON.stringify(json)).toBe(HTTP_STATUS.BAD_REQUEST);
		const answer = json as unknown as {code: string; errors?: Array<{path: string; code: string}>};
		expect(answer.code).toBe(APIErrorCodes.INVALID_FORM_BODY);
		expect(answer.errors).toEqual(
			expect.arrayContaining([
				expect.objectContaining({path, code: ValidationErrorCodes.MESSAGE_RETENTION_INVALID_DURATION}),
			]),
		);
	}

	function sendThreadMessage(token: string, threadId: string, content: string): Promise<MessageResponse> {
		return threadsRequest<MessageResponse>(harness, token)
			.post(`/channels/${threadId}/messages`)
			.body({content})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	async function messageIds(token: string, channelId: string): Promise<Array<string>> {
		const messages = await threadsRequest<Array<MessageResponse>>(harness, token)
			.get(`/channels/${channelId}/messages?limit=100`)
			.execute();
		return messages.map((message) => message.id).sort();
	}

	async function retentionAudit(owner: TestAccount, guildId: string) {
		const log = await createBuilder<GuildAuditLogListResponse>(harness, owner.token)
			.get(`/guilds/${guildId}/audit-logs?action_type=${AuditLogActionType.MESSAGE_RETENTION_DELETE}`)
			.expect(HTTP_STATUS.OK)
			.execute();
		return log.audit_log_entries.map((entry) => ({user_id: entry.user_id, options: entry.options}));
	}

	function run(overrides: Partial<MessageRetentionDeps> = {}) {
		return createMessageRetentionService({random: () => 0.5, ...overrides}).run();
	}

	/** A run `minutes` from now (the audit window is an hour). */
	function runAt(minutes: number, overrides: Partial<MessageRetentionDeps> = {}) {
		return run({clock: () => Date.now() + minutes * 60_000, ...overrides});
	}

	describe('setting', () => {
		it('is advertised in discovery', async () => {
			const discovery = await createBuilderWithoutAuth<{features: {message_retention?: boolean}}>(harness)
				.get('/.well-known/fluxer')
				.execute();
			expect(discovery.features.message_retention).toBe(true);
		});

		it('guild: allowed values, null clears, others refused; always sent', async () => {
			const {owner, guild} = await setupTestGuildWithMembers(harness, 0);
			expect(guild.message_retention_seconds).toBeNull();
			const set = await patchGuild(owner.token, guild.id, {message_retention_seconds: 604_800})
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(set.message_retention_seconds).toBe(604_800);
			await expectInvalid(
				patchGuild(owner.token, guild.id, {message_retention_seconds: 12_345}),
				'message_retention_seconds',
			);
			await expectInvalid(
				patchGuild(owner.token, guild.id, {message_retention_seconds: 0}),
				'message_retention_seconds',
			);
			const cleared = await patchGuild(owner.token, guild.id, {message_retention_seconds: null})
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(cleared.message_retention_seconds).toBeNull();
		});

		it('guild: needs Manage Community', async () => {
			const {members, guild} = await setupTestGuildWithMembers(harness, 1);
			await patchGuild(members[0]!.token, guild.id, {message_retention_seconds: DAY})
				.expect(HTTP_STATUS.FORBIDDEN)
				.execute();
		});

		it('channel: null inherits, 0 turns off, others refused; needs Manage Channels', async () => {
			const {owner, members, guild} = await setupTestGuildWithMembers(harness, 1);
			const channel = await createChannel(harness, owner.token, guild.id, 'kept');
			expect(channel.message_retention_seconds).toBeNull();
			const off = await patchChannel(owner.token, channel.id, {message_retention_seconds: 0})
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(off.message_retention_seconds).toBe(0);
			const year = await patchChannel(owner.token, channel.id, {message_retention_seconds: 31_536_000})
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(year.message_retention_seconds).toBe(31_536_000);
			await expectInvalid(
				patchChannel(owner.token, channel.id, {message_retention_seconds: 60}),
				'message_retention_seconds',
			);
			const inherit = await patchChannel(owner.token, channel.id, {message_retention_seconds: null})
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(inherit.message_retention_seconds).toBeNull();
			await patchChannel(members[0]!.token, channel.id, {message_retention_seconds: DAY})
				.expect(HTTP_STATUS.FORBIDDEN)
				.execute();
		});

		it('changes are audited as GUILD_UPDATE and CHANNEL_UPDATE', async () => {
			const {owner, guild, systemChannel} = await setupTestGuildWithMembers(harness, 0);
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).expect(HTTP_STATUS.OK).execute();
			await patchChannel(owner.token, systemChannel.id, {message_retention_seconds: 0})
				.expect(HTTP_STATUS.OK)
				.execute();
			const changes = async (action: number) => {
				const log = await createBuilder<GuildAuditLogListResponse>(harness, owner.token)
					.get(`/guilds/${guild.id}/audit-logs?action_type=${action}`)
					.execute();
				return log.audit_log_entries.flatMap((entry) => entry.changes ?? []);
			};
			expect(await changes(AuditLogActionType.GUILD_UPDATE)).toContainEqual({
				key: 'message_retention_seconds',
				old_value: null,
				new_value: DAY,
			});
			expect(await changes(AuditLogActionType.CHANNEL_UPDATE)).toContainEqual({
				key: 'message_retention_seconds',
				old_value: null,
				new_value: 0,
			});
		});

		it('registers the community in the index only for a value that deletes', async () => {
			const {owner, guild, systemChannel} = await setupTestGuildWithMembers(harness, 0);
			const guildId = createGuildID(BigInt(guild.id));
			await patchChannel(owner.token, systemChannel.id, {message_retention_seconds: 0}).execute();
			expect(await messageRetentionIndex.list()).not.toContain(guildId);
			await patchChannel(owner.token, systemChannel.id, {message_retention_seconds: DAY}).execute();
			expect(await messageRetentionIndex.list()).toContain(guildId);
		});
	});

	describe('writers', () => {
		it('a channel PATCH that sends a deleting value writes the index even when the value did not change', async () => {
			const {owner, guild, systemChannel} = await setupTestGuildWithMembers(harness, 0);
			const guildId = createGuildID(BigInt(guild.id));
			await patchChannel(owner.token, systemChannel.id, {message_retention_seconds: DAY}).execute();
			await messageRetentionIndex.remove(guildId);
			await patchChannel(owner.token, systemChannel.id, {message_retention_seconds: DAY})
				.expect(HTTP_STATUS.OK)
				.execute();
			expect(await messageRetentionIndex.list()).toContain(guildId);
		});

		it('renaming channels when flexible names are turned off keeps a retention value set since they were read', async () => {
			const {owner, guild} = await setupTestGuildWithMembers(harness, 0);
			const withFeature = await patchGuild(owner.token, guild.id, {
				features: [...guild.features, GuildFeatures.TEXT_CHANNEL_FLEXIBLE_NAMES],
			})
				.expect(HTTP_STATUS.OK)
				.execute();
			const channel = await createChannel(harness, owner.token, guild.id, 'Loud Name');
			expect(channel.name).toBe('Loud Name');
			const stale = await channelRepository.channelData.listGuildChannels(createGuildID(BigInt(guild.id)), 'enrolled');
			await patchChannel(owner.token, channel.id, {message_retention_seconds: DAY}).expect(HTTP_STATUS.OK).execute();
			const original = ChannelDataRepository.prototype.listGuildChannels;
			let served = false;
			const spy = vi.spyOn(ChannelDataRepository.prototype, 'listGuildChannels').mockImplementation(async function (
				this: ChannelDataRepository,
				guildId,
				mode,
			) {
				// Every 'enrolled' read of this PATCH sees the rows as they were before the retention PATCH.
				if (mode === 'enrolled') {
					served = true;
					return stale;
				}
				return original.call(this, guildId, mode);
			});
			try {
				await patchGuild(owner.token, guild.id, {
					features: withFeature.features.filter((feature) => feature !== GuildFeatures.TEXT_CHANNEL_FLEXIBLE_NAMES),
				})
					.expect(HTTP_STATUS.OK)
					.execute();
			} finally {
				spy.mockRestore();
			}
			expect(served).toBe(true);
			const after = await threadsRequest<ChannelResponse>(harness, owner.token)
				.get(`/channels/${channel.id}`)
				.execute();
			expect(after.name).not.toBe('Loud Name');
			expect(after.message_retention_seconds).toBe(DAY);
		});
	});

	describe('job', () => {
		it('deletes old messages, keeps pinned and new ones, sends MESSAGE_DELETE_BULK and audits once', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			const [oldA, oldB, oldPinned] = await backdated(2, async () => [
				await sendChannelMessage(harness, owner.token, systemChannel.id, 'old a'),
				await sendChannelMessage(harness, owner.token, systemChannel.id, 'old b'),
				await sendChannelMessage(harness, owner.token, systemChannel.id, 'old pinned'),
			]);
			await pinMessage(harness, owner.token, systemChannel.id, oldPinned!.id);
			const fresh = await sendChannelMessage(harness, owner.token, systemChannel.id, 'fresh');
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).expect(HTTP_STATUS.OK).execute();
			const before = await messageIds(owner.token, systemChannel.id);
			const dispatch = vi.spyOn(getGatewayService(), 'dispatchGuild');
			dispatch.mockClear();

			const result = await run();

			expect(result).toMatchObject({ran: true, messagesDeleted: 2, threadsDeleted: 0});
			const after = await messageIds(owner.token, systemChannel.id);
			expect(after).not.toContain(oldA!.id);
			expect(after).not.toContain(oldB!.id);
			expect(after).toContain(oldPinned!.id);
			expect(after).toContain(fresh.id);
			expect(before.length - after.length).toBe(2);
			const bulk = dispatch.mock.calls.map(([call]) => call).filter((call) => call.event === 'MESSAGE_DELETE_BULK');
			expect(bulk).toHaveLength(1);
			expect((bulk[0]!.data as {ids: Array<string>}).ids.sort()).toEqual([oldA!.id, oldB!.id].sort());
			// The entry waits for the hour to end.
			expect(await retentionAudit(owner, guild.id)).toEqual([]);

			const again = await runAt(61);
			expect(again.messagesDeleted).toBe(0);
			expect(await retentionAudit(owner, guild.id)).toEqual([
				{user_id: '0', options: {count: 2, channel_count: 1, thread_count: 0}},
			]);
			await runAt(65);
			expect(await retentionAudit(owner, guild.id)).toHaveLength(1);
		});

		it('a channel at 0 keeps its messages under a community value; a channel value works without one', async () => {
			const {owner, guild, kept, own} = await backdated(3, async () => {
				const setup = await setupTestGuildWithMembers(harness, 0);
				return {
					...setup,
					kept: await createChannel(harness, setup.owner.token, setup.guild.id, 'kept'),
					own: await createChannel(harness, setup.owner.token, setup.guild.id, 'own'),
				};
			});
			const [keptMessage, ownMessage] = await backdated(2, async () => [
				await sendChannelMessage(harness, owner.token, kept.id, 'stays'),
				await sendChannelMessage(harness, owner.token, own.id, 'goes'),
			]);
			await patchChannel(owner.token, own.id, {message_retention_seconds: DAY}).expect(HTTP_STATUS.OK).execute();
			await run();
			expect(await messageIds(owner.token, own.id)).not.toContain(ownMessage!.id);
			expect(await messageIds(owner.token, kept.id)).toContain(keptMessage!.id);

			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			await patchChannel(owner.token, kept.id, {message_retention_seconds: 0}).expect(HTTP_STATUS.OK).execute();
			await run();
			expect(await messageIds(owner.token, kept.id)).toContain(keptMessage!.id);
		});

		it('stays within the per-run budget, oldest first', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			const old = await backdated(2, async () => {
				const sent: Array<MessageResponse> = [];
				for (let i = 0; i < 5; i++)
					sent.push(await sendChannelMessage(harness, owner.token, systemChannel.id, `m${i}`));
				return sent;
			});
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			const limits = {...MESSAGE_RETENTION_LIMITS, maxDeletesPerRun: 3};
			const first = await run({limits});
			expect(first.messagesDeleted).toBe(3);
			const left = await messageIds(owner.token, systemChannel.id);
			expect(left).not.toContain(old[0]!.id);
			expect(left).toContain(old[4]!.id);
			const second = await run({limits});
			expect(second.messagesDeleted).toBe(2);
		});

		it('drops a community without any value from the index', async () => {
			const {owner, guild} = await setupTestGuildWithMembers(harness, 0);
			const guildId = createGuildID(BigInt(guild.id));
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			await patchGuild(owner.token, guild.id, {message_retention_seconds: null}).execute();
			expect(await messageRetentionIndex.list()).toContain(guildId);
			const result = await run();
			expect(result.guildsDropped).toBe(1);
			expect(await messageRetentionIndex.list()).not.toContain(guildId);
		});

		it('skips the run while another holds the lock', async () => {
			const result = await run({lock: {acquire: async () => false, extend: async () => true, release: async () => {}}});
			expect(result.ran).toBe(false);
		});

		it('deletes an old thread whole; a thread with a pin keeps it and its starter', async () => {
			const {owner, guild, forum, oldPost, pinnedPost} = await backdated(3, async () => {
				const setup = await setupTestGuildWithMembers(harness, 0);
				const forumChannel = await threadsRequest<ChannelResponse>(harness, setup.owner.token)
					.post(`/guilds/${setup.guild.id}/channels`)
					.body({name: 'forum', type: ChannelTypes.GUILD_FORUM})
					.execute();
				const post = (name: string) =>
					threadsRequest<StartForumThreadResponse>(harness, setup.owner.token)
						.post(`/channels/${forumChannel.id}/threads`)
						.body({name, message: {content: `${name} starter`}})
						.expect(201)
						.execute();
				return {...setup, forum: forumChannel, oldPost: await post('old'), pinnedPost: await post('pinned')};
			});
			const [pinnedReply, plainReply] = await backdated(2, async () => [
				await sendThreadMessage(owner.token, pinnedPost.id, 'pinned reply'),
				await sendThreadMessage(owner.token, pinnedPost.id, 'plain reply'),
			]);
			await threadsRequest(harness, owner.token)
				.put(`/channels/${pinnedPost.id}/pins/${pinnedReply!.id}`)
				.body(null)
				.expect(HTTP_STATUS.NO_CONTENT)
				.execute();
			await backdateThreadCreation(oldPost.id, 3);
			await backdateThreadCreation(pinnedPost.id, 3);
			await patchChannel(owner.token, forum.id, {message_retention_seconds: DAY}).expect(HTTP_STATUS.OK).execute();

			const result = await run();

			expect(result.threadsDeleted).toBe(1);
			await threadsRequest(harness, owner.token).get(`/channels/${oldPost.id}`).expect(HTTP_STATUS.NOT_FOUND).execute();
			const left = await messageIds(owner.token, pinnedPost.id);
			expect(left).toContain(pinnedReply!.id);
			expect(left).not.toContain(plainReply!.id);
			expect(left).toContain(pinnedPost.id);
			await runAt(61);
			expect(await retentionAudit(owner, guild.id)).toEqual([
				{user_id: '0', options: {count: 1, channel_count: 1, thread_count: 1}},
			]);
		});

		it('keeps a text thread source until its thread is gone, then deletes it', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			const threadFrom = async (content: string) => {
				const source = await sendChannelMessage(harness, owner.token, systemChannel.id, content);
				const thread = await threadsRequest<ThreadChannelResponse>(harness, owner.token)
					.post(`/channels/${systemChannel.id}/messages/${source.id}/threads`)
					.body({name: content})
					.expect(201)
					.execute();
				const reply = await sendThreadMessage(owner.token, thread.id, `${content} reply`);
				await backdateThreadCreation(thread.id, 2);
				return {source, thread, reply};
			};
			const {live, dead} = await backdated(2, async () => ({
				live: await threadFrom('live'),
				dead: await threadFrom('dead'),
			}));
			const fresh = await sendThreadMessage(owner.token, live.thread.id, 'fresh reply');
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();

			const first = await run();

			expect(first.threadsDeleted).toBe(1);
			await threadsRequest(harness, owner.token)
				.get(`/channels/${dead.thread.id}`)
				.expect(HTTP_STATUS.NOT_FOUND)
				.execute();
			const liveLeft = await messageIds(owner.token, live.thread.id);
			expect(liveLeft).toContain(fresh.id);
			expect(liveLeft).not.toContain(live.reply.id);
			const parentAfterFirst = await messageIds(owner.token, systemChannel.id);
			expect(parentAfterFirst).toContain(live.source.id);
			expect(parentAfterFirst).toContain(dead.source.id);

			await run();

			const parentAfterSecond = await messageIds(owner.token, systemChannel.id);
			expect(parentAfterSecond).toContain(live.source.id);
			expect(parentAfterSecond).not.toContain(dead.source.id);
		});

		it('keeps a fresh empty thread started from an old message', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			const source = await backdated(2, () => sendChannelMessage(harness, owner.token, systemChannel.id, 'old source'));
			// Created now, so its id (the source's) is two days old but its creation is not.
			const thread = await threadsRequest<ThreadChannelResponse>(harness, owner.token)
				.post(`/channels/${systemChannel.id}/messages/${source.id}/threads`)
				.body({name: 'fresh'})
				.expect(201)
				.execute();
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();

			const result = await run();

			expect(result.threadsDeleted).toBe(0);
			await threadsRequest(harness, owner.token).get(`/channels/${thread.id}`).expect(HTTP_STATUS.OK).execute();
		});

		it('keeps a message pinned between the page read and the delete', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			const [late, plain] = await backdated(2, async () => [
				await sendChannelMessage(harness, owner.token, systemChannel.id, 'pinned late'),
				await sendChannelMessage(harness, owner.token, systemChannel.id, 'plain'),
			]);
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			const repository = getWorkerDependencies().channelRepository;
			const original = repository.messages.getMessagesFresh.bind(repository.messages);
			const spy = vi.spyOn(repository.messages, 'getMessagesFresh').mockImplementation(async (channelId, ids) => {
				await pinMessage(harness, owner.token, systemChannel.id, late!.id);
				return original(channelId, ids);
			});
			try {
				await run();
			} finally {
				spy.mockRestore();
			}
			const left = await messageIds(owner.token, systemChannel.id);
			expect(left).toContain(late!.id);
			expect(left).not.toContain(plain!.id);
		});

		it('defers a whole thread larger than the budget and prunes it instead', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			const thread = await backdated(2, async () => {
				const created = await threadsRequest<ThreadChannelResponse>(harness, owner.token)
					.post(`/channels/${systemChannel.id}/threads`)
					.body({name: 'big', type: ChannelTypes.PUBLIC_THREAD})
					.expect(201)
					.execute();
				for (let i = 0; i < 4; i++) await sendThreadMessage(owner.token, created.id, `old ${i}`);
				return created;
			});
			await backdateThreadCreation(thread.id, 2);
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			const limits = {...MESSAGE_RETENTION_LIMITS, maxDeletesPerRun: 3};

			const result = await run({limits});

			expect(result.threadsDeleted).toBe(0);
			expect(result.messagesDeleted).toBeLessThanOrEqual(3);
			await threadsRequest(harness, owner.token).get(`/channels/${thread.id}`).expect(HTTP_STATUS.OK).execute();
		});

		it('ignores a stored value that is not allowed', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			const old = await backdated(2, () => sendChannelMessage(harness, owner.token, systemChannel.id, 'old'));
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			const guildRepository = getWorkerDependencies().guildRepository;
			const current = await guildRepository.findUnique(createGuildID(BigInt(guild.id)));
			await guildRepository.upsertPartial(
				createGuildID(BigInt(guild.id)),
				{message_retention_seconds: 60},
				current!.toRow(),
			);

			const result = await run();

			expect(result.messagesDeleted).toBe(0);
			expect(await messageIds(owner.token, systemChannel.id)).toContain(old.id);
		});

		it('extends the lock after each community and stops when it is lost', async () => {
			const {owner, guild} = await setupTestGuildWithMembers(harness, 0);
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			const extend = vi.fn(async () => false);
			const result = await run({lock: {acquire: async () => true, extend, release: async () => {}}});
			expect(extend).toHaveBeenCalled();
			expect(result.stoppedEarly).toBe('lock');
		});

		it('stops when the run is out of time', async () => {
			const {owner, guild} = await setupTestGuildWithMembers(harness, 0);
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			const result = await run({limits: {...MESSAGE_RETENTION_LIMITS, maxRunMs: 0}});
			expect(result.stoppedEarly).toBe('budget');
			expect(result.guilds).toBe(0);
		});

		it('reads only up to the cutoff, through the bucket index, with no bookkeeping writes', async () => {
			const {owner, guild, systemChannel} = await backdated(40, () => setupTestGuildWithMembers(harness, 0));
			const old = await backdated(35, () => sendChannelMessage(harness, owner.token, systemChannel.id, 'old'));
			const fresh = await sendChannelMessage(harness, owner.token, systemChannel.id, 'fresh');
			await patchGuild(owner.token, guild.id, {message_retention_seconds: 2_592_000}).execute();
			const repository = getWorkerDependencies().channelRepository;
			const prototype = MessageDataRepository.prototype as unknown as Record<
				string,
				(...args: Array<unknown>) => unknown
			>;
			const spies = [
				vi.spyOn(repository.messages, 'listMessages'),
				vi.spyOn(prototype, 'markBucketEmpty'),
				vi.spyOn(prototype, 'touchBucketWithMessages'),
				vi.spyOn(prototype, 'advanceChannelStateLastMessageIfNewer'),
			];
			const scans = vi.spyOn(repository.messages, 'listOldestBefore');
			try {
				const result = await run();
				expect(result.messagesDeleted).toBeGreaterThanOrEqual(1);
				for (const spy of spies) expect(spy).not.toHaveBeenCalled();
				for (const [, opts] of scans.mock.calls)
					expect(opts.maxBuckets).toBe(MESSAGE_RETENTION_LIMITS.maxBucketsPerScan);
			} finally {
				for (const spy of [...spies, scans]) spy.mockRestore();
			}
			const left = await messageIds(owner.token, systemChannel.id);
			expect(left).not.toContain(old.id);
			expect(left).toContain(fresh.id);
		});

		it('sums several runs within an hour into one entry, and opens a new window after it', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			await backdated(2, async () => {
				for (let i = 0; i < 5; i++) await sendChannelMessage(harness, owner.token, systemChannel.id, `m${i}`);
			});
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			const limits = {...MESSAGE_RETENTION_LIMITS, maxDeletesPerRun: 2};
			const deleted: Array<number> = [];
			for (const minutes of [0, 5, 10]) deleted.push((await runAt(minutes, {limits})).messagesDeleted);
			expect(deleted.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(5);
			// Counts survive across runs: nothing written yet, everything in the window.
			expect(await retentionAudit(owner, guild.id)).toEqual([]);
			await runAt(61, {limits});
			const first = await retentionAudit(owner, guild.id);
			expect(first).toHaveLength(1);
			expect(first[0]!.options?.count).toBe(deleted.reduce((a, b) => a + b, 0));
			expect(first[0]!.user_id).toBe('0');

			// A new window: more old messages, deleted after the first window was written.
			await backdated(2, () => sendChannelMessage(harness, owner.token, systemChannel.id, 'later'));
			const later = await runAt(70, {limits});
			expect(later.messagesDeleted).toBe(1);
			await runAt(100, {limits});
			expect(await retentionAudit(owner, guild.id)).toHaveLength(1);
			await runAt(131, {limits});
			const both = await retentionAudit(owner, guild.id);
			expect(both).toHaveLength(2);
			expect(both.map((entry) => entry.options?.count)).toContain(1);
		});

		it('writes the pending entry for a community that left the index', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			await backdated(2, () => sendChannelMessage(harness, owner.token, systemChannel.id, 'old'));
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			expect((await runAt(0)).messagesDeleted).toBeGreaterThanOrEqual(1);
			await patchGuild(owner.token, guild.id, {message_retention_seconds: null}).execute();
			const later = await runAt(61);
			expect(later.guildsDropped).toBe(1);
			expect(await retentionAudit(owner, guild.id)).toHaveLength(1);
		});

		it('puts the counts back when the entry cannot be written', async () => {
			const {owner, guild, systemChannel} = await backdated(3, () => setupTestGuildWithMembers(harness, 0));
			await backdated(2, () => sendChannelMessage(harness, owner.token, systemChannel.id, 'old'));
			await patchGuild(owner.token, guild.id, {message_retention_seconds: DAY}).execute();
			await runAt(0);
			const failing = {
				createBuilder: () => {
					throw new Error('audit log down');
				},
			} as unknown as MessageRetentionDeps['auditLog'];
			await runAt(61, {auditLog: failing});
			expect(await retentionAudit(owner, guild.id)).toEqual([]);
			await runAt(66);
			expect(await retentionAudit(owner, guild.id)).toHaveLength(1);
		});
	});
});
