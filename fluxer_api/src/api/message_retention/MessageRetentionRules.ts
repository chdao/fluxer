// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, MessageID} from '@app/api/BrandedTypes';
import {createMessageID} from '@app/api/BrandedTypes';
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
	readonly threadId: ChannelID;
	/** The newest message's id, or null when the thread has none (its creation then counts). */
	readonly lastMessageId: MessageID | null;
	/** Whether the thread holds at least one pinned message. */
	readonly hasPins: boolean;
	/** Whether it is a forum post pinned in its forum. */
	readonly pinnedPost: boolean;
}

export type ThreadRetentionAction = 'delete_thread' | 'prune_messages' | 'keep';

/**
 * A thread whose newest message (or creation) is older than the cutoff is deleted whole, unless it holds a pin or is a
 * pinned forum post (deleting it would delete a pin); otherwise only its old messages go.
 */
export function threadRetentionAction(thread: RetentionThread, cutoffId: MessageID): ThreadRetentionAction {
	const lastActivity = thread.lastMessageId ?? (thread.threadId as unknown as MessageID);
	if (lastActivity < cutoffId && !thread.hasPins && !thread.pinnedPost) return 'delete_thread';
	if ((thread.threadId as unknown as MessageID) < cutoffId) return 'prune_messages';
	return 'keep';
}

/** How a run's deletions are bounded: by channel and by run. */
export class RetentionBudget {
	private messagesLeft: number;
	private threadsLeft: number;

	constructor(
		maxMessages: number,
		maxThreads: number,
		private readonly maxPerChannel: number,
	) {
		this.messagesLeft = maxMessages;
		this.threadsLeft = maxThreads;
	}

	get exhausted(): boolean {
		return this.messagesLeft <= 0;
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
