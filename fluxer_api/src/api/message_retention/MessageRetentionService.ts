// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, GuildID, MessageID} from '@app/api/BrandedTypes';
import {createMessageID} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import {
	type CrosspostWorkerService,
	enqueueCrosspostSourceRemoval,
} from '@app/api/channel/services/message/CrosspostPropagation';
import {dispatchMessageDeleteBulk} from '@app/api/channel/services/message/MessageGatewayDispatch';
import {decrementThreadMessageCount, purgeMessageAttachments} from '@app/api/channel/services/message/MessageHelpers';
import {SYSTEM_USER_ID} from '@app/api/constants/Core';
import type {GuildAuditLogService} from '@app/api/guild/GuildAuditLogService';
import type {IPurgeQueue} from '@app/api/infrastructure/CachePurgeQueue';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {Logger} from '@app/api/Logger';
import type {MessageRetentionIndex} from '@app/api/message_retention/MessageRetentionIndex';
import {
	isMessageExpired,
	RetentionBudget,
	retentionCutoffId,
	shuffled,
	threadRetentionAction,
} from '@app/api/message_retention/MessageRetentionRules';
import type {Channel} from '@app/api/models/Channel';
import type {Guild} from '@app/api/models/Guild';
import type {Message} from '@app/api/models/Message';
import type {ThreadState} from '@app/api/models/ThreadState';
import {queueMessageSearchDocumentDeletion} from '@app/api/search/MessageSearchIndexCleanup';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {
	effectiveMessageRetentionSeconds,
	MESSAGE_RETENTION_CHANNEL_OFF,
	MESSAGE_RETENTION_CHANNEL_TYPES,
	MESSAGE_RETENTION_LIMITS,
	type MessageRetentionLimits,
} from '@fluxer/constants/src/MessageRetentionConstants';
import {THREAD_PARENT_CHANNEL_TYPES} from '@fluxer/constants/src/ThreadConstants';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

/** The Valkey lock one run holds, so two runs never overlap. */
export const MESSAGE_RETENTION_LOCK_KEY = 'message_retention:run';
const LOCK_TTL_SECONDS = 600;
/** A message id below every real one: `listMessages` pages oldest first after it. */
const OLDEST = createMessageID(1n);
const FAR_FUTURE = new Date(8_640_000_000_000_000);

export interface MessageRetentionDeps {
	clock: () => number;
	random?: () => number;
	limits?: MessageRetentionLimits;
	index: MessageRetentionIndex;
	guilds: {findUnique(guildId: GuildID): Promise<Guild | null>};
	channels: ChannelRepository;
	storage: IStorageService;
	purgeQueue: IPurgeQueue;
	gateway: IGatewayService;
	workerService: CrosspostWorkerService;
	auditLog: Pick<GuildAuditLogService, 'createBuilder'>;
	threads: {
		deleteThread(params: {
			thread: Channel;
			actorId: typeof SYSTEM_USER_ID;
			auditLogReason: string | null;
			recordGuildAudit: boolean;
		}): Promise<void>;
	};
	lock: {acquire(token: string): Promise<boolean>; release(token: string): Promise<void>};
}

export interface MessageRetentionRunResult {
	/** False when another run held the lock: this one did nothing. */
	ran: boolean;
	guilds: number;
	messagesDeleted: number;
	threadsDeleted: number;
	/** Communities dropped from the index (no value left, or deleted). */
	guildsDropped: number;
}

interface GuildTally {
	messages: number;
	threads: number;
	channels: Set<string>;
}

/**
 * One run of the message retention job (worker task `applyMessageRetention`, every 5 minutes). See
 * `.forgejo/DESIGN-message-retention.md` for the rules; deletions go through the same steps as every other delete
 * path of the API: attachments out of the bucket, the message rows, thread counts, `MESSAGE_DELETE_BULK`, crosspost
 * copies, the search index.
 */
export class MessageRetentionService {
	private readonly limits: MessageRetentionLimits;
	private readonly random: () => number;

	constructor(private readonly deps: MessageRetentionDeps) {
		this.limits = deps.limits ?? MESSAGE_RETENTION_LIMITS;
		this.random = deps.random ?? Math.random;
	}

	async run(): Promise<MessageRetentionRunResult> {
		const result: MessageRetentionRunResult = {
			ran: false,
			guilds: 0,
			messagesDeleted: 0,
			threadsDeleted: 0,
			guildsDropped: 0,
		};
		const token = `${process.pid}:${this.deps.clock()}:${this.random()}`;
		if (!(await this.deps.lock.acquire(token))) return result;
		result.ran = true;
		try {
			const budget = new RetentionBudget(
				this.limits.maxDeletesPerRun,
				this.limits.maxThreadDeletesPerRun,
				this.limits.maxDeletesPerChannel,
			);
			const guildIds = shuffled(await this.deps.index.list(), this.random);
			for (const guildId of guildIds) {
				if (budget.exhausted) break;
				result.guilds += 1;
				try {
					const tally = await this.runGuild(guildId, budget);
					if (tally === null) {
						result.guildsDropped += 1;
						continue;
					}
					result.messagesDeleted += tally.messages;
					result.threadsDeleted += tally.threads;
					await this.recordAudit(guildId, tally);
				} catch (error) {
					Logger.error({error, guildId: guildId.toString()}, 'Message retention failed for a community');
				}
			}
		} finally {
			await this.deps.lock.release(token);
		}
		return result;
	}

	/** Null when the community was dropped from the index. */
	private async runGuild(guildId: GuildID, budget: RetentionBudget): Promise<GuildTally | null> {
		const loaded = await this.loadGuild(guildId);
		if (!loaded || !hasAnyValue(loaded.guild, loaded.channels)) {
			await this.deps.index.remove(guildId);
			// A PATCH writes its row before the index: read again, so one that landed in between is not lost.
			const again = await this.loadGuild(guildId);
			if (again && hasAnyValue(again.guild, again.channels)) {
				await this.deps.index.add(guildId);
				return {messages: 0, threads: 0, channels: new Set()};
			}
			return null;
		}
		const {guild, channels} = loaded;
		const now = this.deps.clock();
		const tally: GuildTally = {messages: 0, threads: 0, channels: new Set()};
		const cutoffs = new Map<ChannelID, MessageID>();
		for (const channel of channels) {
			const seconds = effectiveMessageRetentionSeconds(channel.messageRetentionSeconds, guild.messageRetentionSeconds);
			if (seconds !== null) cutoffs.set(channel.id, retentionCutoffId(now, seconds));
		}
		if (cutoffs.size === 0) return tally;
		for (const channel of shuffled(
			channels.filter((candidate) => cutoffs.has(candidate.id)),
			this.random,
		)) {
			if (budget.exhausted) return tally;
			// A forum or media channel holds no messages of its own, only posts (threads, below).
			if (channel.isThreadOnly()) continue;
			await this.pruneChannel(channel, cutoffs.get(channel.id)!, null, budget, tally);
		}
		const parents = channels.filter(
			(channel) => cutoffs.has(channel.id) && THREAD_PARENT_CHANNEL_TYPES.has(channel.type),
		);
		if (parents.length > 0) await this.runThreads(guildId, parents, cutoffs, budget, tally);
		return tally;
	}

	private async loadGuild(guildId: GuildID): Promise<{guild: Guild; channels: Array<Channel>} | null> {
		const guild = await this.deps.guilds.findUnique(guildId);
		if (!guild) return null;
		const channels = (await this.deps.channels.channelData.listGuildChannels(guildId, 'complete')).filter((channel) =>
			MESSAGE_RETENTION_CHANNEL_TYPES.has(channel.type),
		);
		return {guild, channels};
	}

	private async runThreads(
		guildId: GuildID,
		parents: Array<Channel>,
		cutoffs: Map<ChannelID, MessageID>,
		budget: RetentionBudget,
		tally: GuildTally,
	): Promise<void> {
		const threadIds = shuffled(
			await this.deps.channels.threads.listGuildThreadIds(guildId, {parents}),
			this.random,
		).slice(0, this.limits.maxThreadsPerGuild);
		if (threadIds.length === 0) return;
		const [threadChannels, states] = await Promise.all([
			this.deps.channels.channelData.listChannels(threadIds),
			this.deps.channels.threads.getStates(threadIds),
		]);
		const stateById = new Map<ChannelID, ThreadState>(states.map((state) => [state.threadId, state]));
		for (const thread of threadChannels) {
			if (budget.exhausted) return;
			const state = stateById.get(thread.id);
			const parentId = state?.parentId ?? thread.parentId;
			const cutoff = parentId !== null ? cutoffs.get(parentId) : undefined;
			if (cutoff === undefined) continue;
			const facts = {
				threadId: thread.id,
				lastMessageId: thread.lastMessageId,
				hasPins: false,
				pinnedPost: state?.isPinned ?? false,
			};
			let action = threadRetentionAction(facts, cutoff);
			// The pins are read only for a thread that would go whole.
			if (action === 'delete_thread' && (await this.threadHasPins(thread.id))) {
				action = threadRetentionAction({...facts, hasPins: true}, cutoff);
			}
			if (action === 'keep') continue;
			if (action === 'delete_thread' && !budget.threadsExhausted) {
				await this.deps.threads.deleteThread({
					thread,
					actorId: SYSTEM_USER_ID,
					auditLogReason: null,
					recordGuildAudit: false,
				});
				budget.spendThread();
				tally.threads += 1;
				tally.channels.add((parentId ?? thread.id).toString());
				continue;
			}
			if (action === 'prune_messages') await this.pruneChannel(thread, cutoff, thread.id, budget, tally);
		}
	}

	private async threadHasPins(threadId: ChannelID): Promise<boolean> {
		const pins = await this.deps.channels.messageInteractions.listChannelPins(threadId, FAR_FUTURE, 1);
		return pins.scannedCount > 0;
	}

	/** Deletes the expired messages of one channel or thread, oldest first, within the budget. */
	private async pruneChannel(
		channel: Channel,
		cutoffId: MessageID,
		keptStarterId: ChannelID | null,
		budget: RetentionBudget,
		tally: GuildTally,
	): Promise<void> {
		if (channel.lastMessageId === null && keptStarterId === null) return;
		let after = OLDEST;
		let deletedHere = 0;
		for (let page = 0; page < this.limits.maxPagesPerChannel; page++) {
			const messages = await this.deps.channels.messages.listMessages(
				channel.id,
				undefined,
				this.limits.pageSize,
				after,
			);
			if (messages.length === 0) break;
			const ascending = [...messages].sort(byIdAscending);
			const reachedCutoff = ascending[ascending.length - 1]!.id >= cutoffId;
			const expired = ascending.filter((message) => isMessageExpired(message, cutoffId, keptStarterId));
			const allowed = budget.allow(expired.length, deletedHere);
			if (allowed > 0) {
				await this.deleteBatch(channel, expired.slice(0, allowed));
				budget.spend(allowed);
				deletedHere += allowed;
				tally.messages += allowed;
				tally.channels.add((channel.isThread() ? (channel.parentId ?? channel.id) : channel.id).toString());
			}
			if (allowed < expired.length || reachedCutoff || messages.length < this.limits.pageSize) break;
			after = ascending[ascending.length - 1]!.id;
		}
	}

	private async deleteBatch(channel: Channel, messages: Array<Message>): Promise<void> {
		const {channels, storage, purgeQueue, gateway, workerService} = this.deps;
		for (let start = 0; start < messages.length; start += this.limits.pageSize) {
			const batch = messages.slice(start, start + this.limits.pageSize);
			const messageIds = batch.map((message) => message.id);
			await Promise.all(batch.map((message) => purgeMessageAttachments(message, storage, purgeQueue)));
			await channels.messages.bulkDeleteMessages(channel.id, messageIds);
			await decrementThreadMessageCount(channels, channel, messageIds);
			await dispatchMessageDeleteBulk({gatewayService: gateway, channel, messageIds});
			await enqueueCrosspostSourceRemoval(workerService, {messages: batch, mode: 'source_deleted', channel});
			queueMessageSearchDocumentDeletion(messageIds, {context: {source: 'message_retention'}});
		}
	}

	private async recordAudit(guildId: GuildID, tally: GuildTally): Promise<void> {
		if (tally.messages === 0 && tally.threads === 0) return;
		try {
			await this.deps.auditLog
				.createBuilder(guildId, SYSTEM_USER_ID)
				.withAction(AuditLogActionType.MESSAGE_RETENTION_DELETE, null)
				.withMetadata({
					count: tally.messages.toString(),
					channel_count: tally.channels.size.toString(),
					thread_count: tally.threads.toString(),
				})
				.commit();
		} catch (error) {
			Logger.error({error, guildId: guildId.toString()}, 'Could not record a message retention audit entry');
		}
	}
}

/** The run lock on Valkey: held at most 10 minutes, so a crashed run never blocks the next ones for long. */
export function kvMessageRetentionLock(
	kv: Pick<IKVProvider, 'acquireLock' | 'releaseLock'>,
): MessageRetentionDeps['lock'] {
	return {
		acquire: (token) => kv.acquireLock(MESSAGE_RETENTION_LOCK_KEY, token, LOCK_TTL_SECONDS),
		release: async (token) => {
			await kv.releaseLock(MESSAGE_RETENTION_LOCK_KEY, token);
		},
	};
}

function byIdAscending(a: Message, b: Message): number {
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

/** Whether the community or one of its channels still sets a value that deletes something. */
function hasAnyValue(guild: Guild, channels: ReadonlyArray<Channel>): boolean {
	if (guild.messageRetentionSeconds !== null) return true;
	return channels.some(
		(channel) =>
			channel.messageRetentionSeconds !== null && channel.messageRetentionSeconds !== MESSAGE_RETENTION_CHANNEL_OFF,
	);
}
