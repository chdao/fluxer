// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, MessageID} from '@app/api/BrandedTypes';
import {createMessageID} from '@app/api/BrandedTypes';
import {
	isMessageRetentionDuration,
	MESSAGE_RETENTION_CHANNEL_OFF,
} from '@fluxer/constants/src/MessageRetentionConstants';
import {ServerMessageFlags} from '@fluxer/constants/src/ThreadConstants';
import {createSnowflakeFromTimestamp} from '@fluxer/snowflake/src/Snowflake';

/**
 * The pure rules of message retention (charles/fluxer-native#1589); the job (`MessageRetentionService`) only reads,
 * deletes and counts. Design: `.forgejo/DESIGN-message-retention.md`.
 */

/** The first message id at or after `now - seconds`: messages with a smaller id are older than the limit. */
export function retentionCutoffId(now: number, seconds: number): MessageID {
	return createMessageID(createSnowflakeFromTimestamp(now - seconds * 1000));
}

export interface RetentionMessage {
	readonly id: MessageID;
	readonly pinnedTimestamp: Date | null;
	readonly flags: number;
}

/**
 * Whether retention deletes this message: older than the cutoff, not pinned, not the source of a thread (it goes once
 * its thread is gone) and, inside a thread that is kept, not the thread's starter (the message whose id is the
 * thread's).
 */
export function isMessageExpired(
	message: RetentionMessage,
	cutoffId: MessageID,
	keptStarterId: ChannelID | null = null,
): boolean {
	if (message.id >= cutoffId) return false;
	if (message.pinnedTimestamp) return false;
	if ((message.flags & ServerMessageFlags.HAS_THREAD) !== 0) return false;
	if (keptStarterId !== null && message.id === (keptStarterId as unknown as MessageID)) return false;
	return true;
}

export interface RetentionThread {
	/** The newest message's id, or null when the thread has none. */
	readonly lastMessageId: MessageID | null;
	/**
	 * When the thread was created, as a message id (`ThreadState.createdAt`). Not the thread's id: a thread started
	 * from a message has that message's id, which can be far older than the thread.
	 */
	readonly createdAtId: MessageID;
	/** Whether the thread holds at least one pinned message. */
	readonly hasPins: boolean;
	/** Whether it is a forum post pinned in its forum. */
	readonly pinnedPost: boolean;
}

export type ThreadRetentionAction = 'delete_thread' | 'prune_messages' | 'keep';

/**
 * A thread whose last activity (its newest message or its creation, whichever is later) is older than the cutoff is
 * deleted whole, unless it holds a pin or is a pinned forum post (deleting it would delete a pin); otherwise only its old
 * messages go. A thread created after the cutoff holds no message older than it: nothing to do.
 */
export function threadRetentionAction(thread: RetentionThread, cutoffId: MessageID): ThreadRetentionAction {
	const lastActivity =
		thread.lastMessageId !== null && thread.lastMessageId > thread.createdAtId
			? thread.lastMessageId
			: thread.createdAtId;
	if (lastActivity < cutoffId && !thread.hasPins && !thread.pinnedPost) return 'delete_thread';
	if (thread.createdAtId < cutoffId) return 'prune_messages';
	return 'keep';
}

/** A message id for a moment, to compare a creation time with message ids. */
export function idAtTime(date: Date): MessageID {
	return createMessageID(createSnowflakeFromTimestamp(date.getTime()));
}

/**
 * A stored value as the job uses it. Only an allowed duration (or a channel's 0) is taken; anything else, which no
 * PATCH accepts but a row could still hold, counts as off and is reported as `invalid`.
 */
export function storedRetention(
	value: number | null | undefined,
	kind: 'guild' | 'channel',
): {seconds: number | null; invalid: boolean} {
	if (value == null) return {seconds: null, invalid: false};
	if (kind === 'channel' && value === MESSAGE_RETENTION_CHANNEL_OFF) return {seconds: value, invalid: false};
	if (isMessageRetentionDuration(value)) return {seconds: value, invalid: false};
	return {seconds: kind === 'channel' ? MESSAGE_RETENTION_CHANNEL_OFF : null, invalid: true};
}

/** How a run is bounded: deletions by channel and by run, whole threads, database reads and time. */
export class RetentionBudget {
	private messagesLeft: number;
	private threadsLeft: number;
	private readsLeft: number;

	constructor(
		maxMessages: number,
		maxThreads: number,
		private readonly maxPerChannel: number,
		maxReads = Number.POSITIVE_INFINITY,
		private readonly deadline = Number.POSITIVE_INFINITY,
		private readonly clock: () => number = Date.now,
	) {
		this.messagesLeft = maxMessages;
		this.threadsLeft = maxThreads;
		this.readsLeft = maxReads;
	}

	/** Nothing more may be started: no deletions, reads or time left. */
	get exhausted(): boolean {
		return this.messagesLeft <= 0 || this.readsLeft <= 0 || this.clock() >= this.deadline;
	}

	get remainingMessages(): number {
		return Math.max(0, this.messagesLeft);
	}

	spendReads(reads: number): void {
		this.readsLeft -= reads;
	}

	get threadsExhausted(): boolean {
		return this.threadsLeft <= 0;
	}

	/** How many of `wanted` messages may still be deleted in a channel that has had `deletedInChannel` this run. */
	allow(wanted: number, deletedInChannel: number): number {
		return Math.max(0, Math.min(wanted, this.messagesLeft, this.maxPerChannel - deletedInChannel));
	}

	spend(messages: number): void {
		this.messagesLeft -= messages;
	}

	spendThread(): void {
		this.threadsLeft -= 1;
	}
}

/** A Fisher-Yates shuffle into a new array, so no community or channel is always last in a run. */
export function shuffled<T>(values: ReadonlyArray<T>, random: () => number = Math.random): Array<T> {
	const out = [...values];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		[out[i], out[j]] = [out[j]!, out[i]!];
	}
	return out;
}
