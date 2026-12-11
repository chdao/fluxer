// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, GuildID, MessageID} from '@app/api/BrandedTypes';
import {createChannelID, createMessageID} from '@app/api/BrandedTypes';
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
import type {AuditCounts, MessageRetentionAuditWindow} from '@app/api/message_retention/MessageRetentionAuditWindow';
import type {MessageRetentionIndex} from '@app/api/message_retention/MessageRetentionIndex';
import {
	idAtTime,
	isMessageExpired,
	RetentionBudget,
	retentionCutoffId,
	shuffled,
	storedRetention,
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
const MESSAGE_RETENTION_LOCK_KEY = 'message_retention:run';
const LOCK_TTL_SECONDS = 600;
/** Extended to this after each community, so a long run keeps the lock (its time budget is well under it). */
const LOCK_EXTEND_SECONDS = 600;
const FAR_FUTURE = new Date(8_640_000_000_000_000);
/** A message id above every real one. */
const NEWEST = createMessageID((1n << 63n) - 1n);
/** Where each parent's thread walk got to, so successive runs page through all its threads. */
const THREAD_CURSOR_PREFIX = 'message_retention:threads:';
const THREAD_CURSOR_TTL_SECONDS = 86_400;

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
	lock: {
		acquire(token: string): Promise<boolean>;
		extend(token: string): Promise<boolean>;
		release(token: string): Promise<void>;
	};
	/** The hourly audit entry's pending counts (`MessageRetentionAuditWindow`). */
	auditWindow: MessageRetentionAuditWindow;
	threadCursors: {
		get(parentId: ChannelID): Promise<ChannelID | null>;
		set(parentId: ChannelID, after: ChannelID | null): Promise<void>;
	};
}

export interface MessageRetentionRunResult {
	/** False when another run held the lock: this one did nothing. */
	ran: boolean;
	guilds: number;
	messagesDeleted: number;
	threadsDeleted: number;
	/** Communities dropped from the index (no value left, or deleted). */
	guildsDropped: number;
	/** Why the run stopped before the end of the index: `budget` (deletions, reads or time) or `lock` (lost). */
	stoppedEarly?: 'budget' | 'lock';
}

interface GuildTally {
	messages: number;
	threads: number;
	channels: Set<string>;
}

interface LoadedGuild {
	guild: Guild;
	channels: Array<Channel>;
	/** The community's value as the job takes it (an invalid stored value counts as off). */
	guildSeconds: number | null;
	/** Each channel's own value as the job takes it. */
	channelSeconds: Map<ChannelID, number | null>;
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
				this.limits.maxReadsPerRun,
				this.deps.clock() + this.limits.maxRunMs,
				this.deps.clock,
			);
			const guildIds = shuffled(await this.deps.index.list(), this.random);
			budget.spendReads(1);
			for (const guildId of guildIds) {
				if (budget.exhausted) {
					result.stoppedEarly = 'budget';
					break;
				}
				result.guilds += 1;
				try {
					const tally = await this.runGuild(guildId, budget);
					if (tally === null) {
						result.guildsDropped += 1;
					} else {
						result.messagesDeleted += tally.messages;
						result.threadsDeleted += tally.threads;
						await this.addToAuditWindow(guildId, tally);
					}
				} catch (error) {
					Logger.error({error, guildId: guildId.toString()}, 'Message retention failed for a community');
				}
				if (!(await this.deps.lock.extend(token))) {
					result.stoppedEarly = 'lock';
					break;
				}
			}
			// Every community with pending counts, those that deleted nothing this run or left the index included.
			await this.flushAuditWindows();
		} finally {
			await this.deps.lock.release(token);
		}
		return result;
	}

	/** Null when the community was dropped from the index. */
	private async runGuild(guildId: GuildID, budget: RetentionBudget): Promise<GuildTally | null> {
		const loaded = await this.loadGuild(guildId, budget);
		if (!loaded || !hasAnyValue(loaded)) {
			await this.deps.index.remove(guildId);
			// A PATCH writes its row before the index: read again, so one that landed in between is not lost.
			const again = await this.loadGuild(guildId, budget);
			if (again && hasAnyValue(again)) {
				await this.deps.index.add(guildId);
				return {messages: 0, threads: 0, channels: new Set()};
			}
			return null;
		}
		const {channels} = loaded;
		const now = this.deps.clock();
		const tally: GuildTally = {messages: 0, threads: 0, channels: new Set()};
		const cutoffs = new Map<ChannelID, MessageID>();
		for (const channel of channels) {
			const seconds = effectiveMessageRetentionSeconds(loaded.channelSeconds.get(channel.id), loaded.guildSeconds);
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
		if (parents.length > 0) await this.runThreads(parents, cutoffs, budget, tally);
		return tally;
	}

	private async loadGuild(guildId: GuildID, budget: RetentionBudget): Promise<LoadedGuild | null> {
		const guild = await this.deps.guilds.findUnique(guildId);
		budget.spendReads(1);
		if (!guild) return null;
		const channels = (await this.deps.channels.channelData.listGuildChannels(guildId, 'complete')).filter((channel) =>
			MESSAGE_RETENTION_CHANNEL_TYPES.has(channel.type),
		);
		budget.spendReads(2);
		const guildValue = storedRetention(guild.messageRetentionSeconds, 'guild');
		if (guildValue.invalid) warnInvalid(guildId, null, guild.messageRetentionSeconds);
		const channelSeconds = new Map<ChannelID, number | null>();
		for (const channel of channels) {
			const value = storedRetention(channel.messageRetentionSeconds, 'channel');
			if (value.invalid) warnInvalid(guildId, channel.id, channel.messageRetentionSeconds);
			channelSeconds.set(channel.id, value.seconds);
		}
		return {guild, channels, guildSeconds: guildValue.seconds, channelSeconds};
	}

	/**
	 * Up to `maxThreadsPerGuild` threads of these parents, a page per parent from where the last run stopped
	 * (`threadCursors`), so no run reads every thread row and every thread is reached over successive runs.
	 */
	private async sampleThreads(parents: Array<Channel>, budget: RetentionBudget): Promise<Array<ChannelID>> {
		const out: Array<ChannelID> = [];
		const perParent = Math.max(1, Math.ceil(this.limits.maxThreadsPerGuild / parents.length));
		for (const parent of shuffled(parents, this.random)) {
			const room = Math.min(perParent, this.limits.maxThreadsPerGuild - out.length);
			if (room <= 0 || budget.exhausted) break;
			const after = await this.deps.threadCursors.get(parent.id);
			const page = await this.deps.channels.threads.listThreadIdsByParent(parent.id, {
				...(after !== null ? {after} : {}),
				limit: room,
			});
			budget.spendReads(1);
			out.push(...page);
			await this.deps.threadCursors.set(parent.id, page.length < room ? null : page[page.length - 1]!);
		}
		return out;
	}

	private async runThreads(
		parents: Array<Channel>,
		cutoffs: Map<ChannelID, MessageID>,
		budget: RetentionBudget,
		tally: GuildTally,
	): Promise<void> {
		const threadIds = await this.sampleThreads(parents, budget);
		if (threadIds.length === 0) return;
		const [threadChannels, states] = await Promise.all([
			this.deps.channels.channelData.listChannels(threadIds),
			this.deps.channels.threads.getStates(threadIds),
		]);
		budget.spendReads(2);
		const stateById = new Map<ChannelID, ThreadState>(states.map((state) => [state.threadId, state]));
		for (const thread of threadChannels) {
			if (budget.exhausted) return;
			const state = stateById.get(thread.id);
			const parentId = state?.parentId ?? thread.parentId;
			const cutoff = parentId !== null ? cutoffs.get(parentId) : undefined;
			if (cutoff === undefined) continue;
			const facts = {
				lastMessageId: thread.lastMessageId,
				createdAtId: state ? idAtTime(state.createdAt) : (thread.id as unknown as MessageID),
				hasPins: false,
				pinnedPost: state?.isPinned ?? false,
			};
			let action = threadRetentionAction(facts, cutoff);
			if (action === 'keep') continue;
			if (action === 'delete_thread') {
				// Wait for a later run rather than prune a thread that is due to go whole.
				if (budget.threadsExhausted) continue;
				action = await this.recheckWholeThread(thread.id, cutoff, budget);
			}
			if (action === 'delete_thread') {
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

	/**
	 * Right before a whole-thread delete, from the rows as they are now: the thread still exists and is not a pinned
	 * post, it holds no message at or after the cutoff (read from the messages, not the denormalised
	 * `last_message_id`), it holds no pin, and it fits in what is left of the run's message budget. A thread too large
	 * for the budget is pruned instead (its old messages go over several runs until it fits).
	 */
	private async recheckWholeThread(
		threadId: ChannelID,
		cutoff: MessageID,
		budget: RetentionBudget,
	): Promise<'delete_thread' | 'prune_messages' | 'keep'> {
		const [channel, state] = await Promise.all([
			this.deps.channels.channelData.findUnique(threadId),
			this.deps.channels.threads.getState(threadId),
		]);
		budget.spendReads(2);
		if (!channel || !state) return 'keep';
		const newer = await this.deps.channels.messages.listOldestBefore(threadId, {
			after: createMessageID((cutoff as bigint) - 1n),
			before: NEWEST,
			limit: 1,
			maxBuckets: this.limits.maxBucketsPerScan,
		});
		budget.spendReads(newer.reads);
		const action = threadRetentionAction(
			{
				lastMessageId: newer.messages[0]?.id ?? channel.lastMessageId,
				createdAtId: idAtTime(state.createdAt),
				hasPins: await this.threadHasPins(threadId, budget),
				pinnedPost: state.isPinned,
			},
			cutoff,
		);
		if (action !== 'delete_thread') return action;
		if (newer.messages.length > 0) return 'prune_messages';
		const stats = await this.deps.channels.threads.getStats(threadId);
		budget.spendReads(1);
		if (stats.messageCount > budget.remainingMessages) return 'prune_messages';
		budget.spend(stats.messageCount);
		return 'delete_thread';
	}

	private async threadHasPins(threadId: ChannelID, budget: RetentionBudget): Promise<boolean> {
		const pins = await this.deps.channels.messageInteractions.listChannelPins(threadId, FAR_FUTURE, 1);
		budget.spendReads(2);
		return pins.scannedCount > 0;
	}

	/**
	 * Deletes the expired messages of one channel or thread, oldest first, within the budget. Reads only between the
	 * cursor and the cutoff (`listOldestBefore`), and reads the rows again right before deleting them, so a message
	 * pinned or given a thread since the page was read is kept.
	 */
	private async pruneChannel(
		channel: Channel,
		cutoffId: MessageID,
		keptStarterId: ChannelID | null,
		budget: RetentionBudget,
		tally: GuildTally,
	): Promise<void> {
		if (channel.lastMessageId === null && keptStarterId === null) return;
		let after: MessageID | null = null;
		let deletedHere = 0;
		for (let page = 0; page < this.limits.maxPagesPerChannel; page++) {
			if (budget.exhausted) return;
			const listed = await this.deps.channels.messages.listOldestBefore(channel.id, {
				after,
				before: cutoffId,
				limit: this.limits.pageSize,
				maxBuckets: this.limits.maxBucketsPerScan,
			});
			budget.spendReads(listed.reads);
			const messages = listed.messages;
			if (messages.length === 0) return;
			const candidates = messages.filter((message) => isMessageExpired(message, cutoffId, keptStarterId));
			const wanted = budget.allow(candidates.length, deletedHere);
			if (wanted > 0) {
				const fresh = await this.deps.channels.messages.getMessagesFresh(
					channel.id,
					candidates.slice(0, wanted).map((message) => message.id),
				);
				budget.spendReads(fresh.reads);
				const expired = fresh.messages
					.filter((message) => isMessageExpired(message, cutoffId, keptStarterId))
					.sort(byIdAscending);
				if (expired.length > 0) {
					await this.deleteBatch(channel, expired);
					budget.spend(expired.length);
					deletedHere += expired.length;
					tally.messages += expired.length;
					tally.channels.add((channel.isThread() ? (channel.parentId ?? channel.id) : channel.id).toString());
				}
			}
			if (wanted < candidates.length || listed.reachedBefore || messages.length < this.limits.pageSize) return;
			after = messages[messages.length - 1]!.id;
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

	private async addToAuditWindow(guildId: GuildID, tally: GuildTally): Promise<void> {
		if (tally.messages === 0 && tally.threads === 0) return;
		try {
			await this.deps.auditWindow.add(
				guildId,
				{count: tally.messages, channel_count: tally.channels.size, thread_count: tally.threads},
				this.deps.clock(),
			);
		} catch (error) {
			Logger.error({error, guildId: guildId.toString()}, 'Could not add to the message retention audit counts');
		}
	}

	/**
	 * Writes one `MESSAGE_RETENTION_DELETE` entry per community whose window is an hour old, with the window's summed
	 * counts. The counts are taken (GETDEL) before the entry is written and put back if the write fails.
	 */
	private async flushAuditWindows(): Promise<void> {
		let pending: Array<GuildID>;
		try {
			pending = await this.deps.auditWindow.pending();
		} catch (error) {
			Logger.error({error}, 'Could not read the pending message retention audit counts');
			return;
		}
		const now = this.deps.clock();
		for (const guildId of pending) {
			try {
				const taken = await this.deps.auditWindow.takeIfDue(guildId, now);
				if (taken === null) continue;
				try {
					await this.writeAudit(guildId, taken.counts);
				} catch (error) {
					await this.deps.auditWindow.restore(guildId, taken.counts, taken.windowStart);
					throw error;
				}
			} catch (error) {
				Logger.error({error, guildId: guildId.toString()}, 'Could not record a message retention audit entry');
			}
		}
	}

	private async writeAudit(guildId: GuildID, counts: AuditCounts): Promise<void> {
		if (counts.count === 0 && counts.thread_count === 0) return;
		await this.deps.auditLog
			.createBuilder(guildId, SYSTEM_USER_ID)
			.withAction(AuditLogActionType.MESSAGE_RETENTION_DELETE, null)
			.withMetadata({
				count: counts.count.toString(),
				channel_count: counts.channel_count.toString(),
				thread_count: counts.thread_count.toString(),
			})
			.commit();
	}
}

/** The run lock on Valkey: 10 minutes, extended after each community, so a crashed run never blocks for long. */
export function kvMessageRetentionLock(
	kv: Pick<IKVProvider, 'acquireLock' | 'extendLock' | 'releaseLock'>,
): MessageRetentionDeps['lock'] {
	return {
		acquire: (token) => kv.acquireLock(MESSAGE_RETENTION_LOCK_KEY, token, LOCK_TTL_SECONDS),
		extend: (token) => kv.extendLock(MESSAGE_RETENTION_LOCK_KEY, token, LOCK_EXTEND_SECONDS),
		release: async (token) => {
			await kv.releaseLock(MESSAGE_RETENTION_LOCK_KEY, token);
		},
	};
}

/** Each parent's thread cursor on Valkey (`message_retention:threads:<parent id>`, kept a day). */
export function kvThreadCursors(kv: Pick<IKVProvider, 'get' | 'set' | 'del'>): MessageRetentionDeps['threadCursors'] {
	return {
		get: async (parentId) => {
			const value = await kv.get(`${THREAD_CURSOR_PREFIX}${parentId}`);
			return value && /^\d{1,20}$/.test(value) ? createChannelID(BigInt(value)) : null;
		},
		set: async (parentId, after) => {
			const key = `${THREAD_CURSOR_PREFIX}${parentId}`;
			if (after === null) await kv.del(key);
			else await kv.set(key, after.toString(), 'EX', THREAD_CURSOR_TTL_SECONDS);
		},
	};
}

function byIdAscending(a: Message, b: Message): number {
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

function warnInvalid(guildId: GuildID, channelId: ChannelID | null, value: number | null): void {
	Logger.warn(
		{guildId: guildId.toString(), channelId: channelId?.toString() ?? null, value},
		'Ignoring a stored message retention value that is not allowed; treated as off',
	);
}

/** Whether the community or one of its channels still sets a value that deletes something. */
function hasAnyValue(loaded: LoadedGuild): boolean {
	if (loaded.guildSeconds !== null) return true;
	for (const seconds of loaded.channelSeconds.values()) {
		if (seconds !== null && seconds !== MESSAGE_RETENTION_CHANNEL_OFF) return true;
	}
	return false;
}
