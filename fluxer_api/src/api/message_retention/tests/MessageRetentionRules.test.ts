// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createMessageID, type MessageID} from '@app/api/BrandedTypes';
import {
	isMessageExpired,
	RetentionBudget,
	retentionCutoffId,
	shuffled,
	storedRetention,
	threadRetentionAction,
} from '@app/api/message_retention/MessageRetentionRules';
import {ServerMessageFlags} from '@fluxer/constants/src/ThreadConstants';
import {createSnowflakeFromTimestamp} from '@fluxer/snowflake/src/Snowflake';
import {describe, expect, it} from 'vitest';

const NOW = Date.UTC(2026, 11, 11, 12);
const DAY = 86_400;

function idAt(ms: number): MessageID {
	return createMessageID(createSnowflakeFromTimestamp(ms));
}

function message(ms: number, extra: {pinned?: boolean; flags?: number} = {}) {
	return {id: idAt(ms), pinnedTimestamp: extra.pinned ? new Date(NOW) : null, flags: extra.flags ?? 0};
}

describe('retention cutoff', () => {
	it('is the first id at now minus the duration', () => {
		const cutoff = retentionCutoffId(NOW, DAY);
		expect(idAt(NOW - DAY * 1000 - 1) < cutoff).toBe(true);
		expect(idAt(NOW - DAY * 1000) >= cutoff).toBe(true);
	});
});

describe('isMessageExpired', () => {
	const cutoff = retentionCutoffId(NOW, DAY);

	it('deletes only messages older than the cutoff', () => {
		expect(isMessageExpired(message(NOW - 2 * DAY * 1000), cutoff)).toBe(true);
		expect(isMessageExpired(message(NOW - 1000), cutoff)).toBe(false);
	});

	it('never deletes a pinned message', () => {
		expect(isMessageExpired(message(NOW - 400 * DAY * 1000, {pinned: true}), cutoff)).toBe(false);
	});

	it('keeps a thread source until its thread is gone', () => {
		expect(isMessageExpired(message(NOW - 2 * DAY * 1000, {flags: ServerMessageFlags.HAS_THREAD}), cutoff)).toBe(false);
		expect(
			isMessageExpired(
				message(NOW - 2 * DAY * 1000, {flags: ServerMessageFlags.FAILED_TO_MENTION_SOME_ROLES_IN_THREAD}),
				cutoff,
			),
		).toBe(true);
	});

	it('keeps the starter of a thread that lives', () => {
		const starter = message(NOW - 2 * DAY * 1000);
		const threadId = starter.id as unknown as ChannelID;
		expect(isMessageExpired(starter, cutoff, threadId)).toBe(false);
		expect(isMessageExpired(message(NOW - 2 * DAY * 1000 + 5), cutoff, threadId)).toBe(true);
		expect(isMessageExpired(starter, cutoff, null)).toBe(true);
	});
});

describe('threadRetentionAction', () => {
	const cutoff = retentionCutoffId(NOW, DAY);
	const oldCreation = idAt(NOW - 10 * DAY * 1000);
	const newCreation = idAt(NOW - 1000);
	const base = {lastMessageId: idAt(NOW - 3 * DAY * 1000), createdAtId: oldCreation, hasPins: false, pinnedPost: false};

	it('deletes a thread whole when its newest message is older than the limit', () => {
		expect(threadRetentionAction(base, cutoff)).toBe('delete_thread');
	});

	it('uses the creation when the thread has no message', () => {
		expect(threadRetentionAction({...base, lastMessageId: null}, cutoff)).toBe('delete_thread');
		expect(threadRetentionAction({...base, createdAtId: newCreation, lastMessageId: null}, cutoff)).toBe('keep');
	});

	it('keeps a fresh empty thread started from an old message (its id is the old message id)', () => {
		// The thread's id is the source message's, 30 days old; it was created a minute ago and holds no message.
		expect(threadRetentionAction({...base, lastMessageId: null, createdAtId: idAt(NOW - 60_000)}, cutoff)).toBe('keep');
	});

	it('takes the later of the newest message and the creation', () => {
		expect(
			threadRetentionAction({...base, lastMessageId: idAt(NOW - 3 * DAY * 1000), createdAtId: newCreation}, cutoff),
		).toBe('keep');
	});

	it('prunes old messages inside a thread that is still active', () => {
		expect(threadRetentionAction({...base, lastMessageId: idAt(NOW - 1000)}, cutoff)).toBe('prune_messages');
	});

	it('never deletes whole a thread with a pin or a pinned forum post; prunes it instead', () => {
		expect(threadRetentionAction({...base, hasPins: true}, cutoff)).toBe('prune_messages');
		expect(threadRetentionAction({...base, pinnedPost: true}, cutoff)).toBe('prune_messages');
	});

	it('leaves a thread created after the cutoff alone', () => {
		expect(threadRetentionAction({...base, createdAtId: newCreation, lastMessageId: idAt(NOW - 500)}, cutoff)).toBe(
			'keep',
		);
	});
});

describe('storedRetention', () => {
	it('takes allowed values and treats anything else as off', () => {
		expect(storedRetention(null, 'guild')).toEqual({seconds: null, invalid: false});
		expect(storedRetention(DAY, 'guild')).toEqual({seconds: DAY, invalid: false});
		expect(storedRetention(0, 'guild')).toEqual({seconds: null, invalid: true});
		expect(storedRetention(60, 'guild')).toEqual({seconds: null, invalid: true});
		expect(storedRetention(null, 'channel')).toEqual({seconds: null, invalid: false});
		expect(storedRetention(0, 'channel')).toEqual({seconds: 0, invalid: false});
		expect(storedRetention(DAY, 'channel')).toEqual({seconds: DAY, invalid: false});
		expect(storedRetention(-5, 'channel')).toEqual({seconds: 0, invalid: true});
	});
});

describe('RetentionBudget', () => {
	it('bounds deletions by channel and by run', () => {
		const budget = new RetentionBudget(250, 2, 100);
		expect(budget.allow(150, 0)).toBe(100);
		expect(budget.allow(150, 60)).toBe(40);
		budget.spend(100);
		budget.spend(100);
		expect(budget.allow(150, 0)).toBe(50);
		budget.spend(50);
		expect(budget.exhausted).toBe(true);
		expect(budget.allow(10, 0)).toBe(0);
	});

	it('is exhausted by reads and by time too', () => {
		const reads = new RetentionBudget(10, 1, 10, 3);
		reads.spendReads(3);
		expect(reads.exhausted).toBe(true);
		let now = 0;
		const time = new RetentionBudget(10, 1, 10, 100, 1000, () => now);
		expect(time.exhausted).toBe(false);
		now = 1000;
		expect(time.exhausted).toBe(true);
	});

	it('bounds whole thread deletions', () => {
		const budget = new RetentionBudget(10, 1, 10);
		expect(budget.threadsExhausted).toBe(false);
		budget.spendThread();
		expect(budget.threadsExhausted).toBe(true);
	});
});

describe('shuffled', () => {
	it('keeps every value and leaves the input alone', () => {
		const input = [1, 2, 3, 4, 5];
		const out = shuffled(input, () => 0);
		expect([...out].sort()).toEqual(input);
		expect(input).toEqual([1, 2, 3, 4, 5]);
	});
});
