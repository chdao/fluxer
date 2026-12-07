// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID, createMessageID, createUserID, type MessageID} from '@app/api/BrandedTypes';
import {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {MessageDeletionRepository} from '@app/api/channel/repositories/message/MessageDeletionRepository';
import {setCassandraQueryExecutorForTesting, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import {Messages} from '@app/api/Tables';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {TIMESTAMP_SHIFT} from '@fluxer/snowflake/src/Snowflake';
import * as BucketUtils from '@fluxer/snowflake/src/SnowflakeBuckets';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

const CAP = 100;
const MAX_BUCKETS = 64;
const AUTHOR_ID = createUserID(7n);
const WRITE_ACTIONS = new Set(['upsert', 'insert', 'patch', 'delete', 'batch']);

let executor: InMemoryCassandraQueryExecutor;
let repository: MessageDataRepository;
let nextChannel = 1n;

/** A snowflake inside the given 10-day bucket, `seq` milliseconds after the bucket starts. */
function idIn(bucket: number, seq: number): bigint {
	return (BigInt(bucket) * BucketUtils.SNOWFLAKE_BUCKET_SIZE_MS + BigInt(seq)) << TIMESTAMP_SHIFT;
}

function newChannel(): ChannelID {
	nextChannel += 1n;
	return createChannelID(idIn(1, Number(nextChannel)));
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

/** Writes messages through the repository's own insert; returns their ids, oldest first. */
async function post(channelId: ChannelID, bucket: number, count: number, firstSeq = 1): Promise<Array<MessageID>> {
	const ids: Array<MessageID> = [];
	for (let i = 0; i < count; i += 1) {
		const id = createMessageID(idIn(bucket, firstSeq + i));
		await repository.upsertMessage(messageRow(channelId, id), null);
		ids.push(id);
	}
	return ids;
}

/** Counts and checks that the count wrote nothing. */
async function count(
	channelId: ChannelID,
	after: MessageID | null,
	maxBuckets = MAX_BUCKETS,
): Promise<{count: number; through: MessageID | null}> {
	const start = executor.executed.length;
	const result = await repository.countMessagesAfter(channelId, after, CAP, maxBuckets);
	const writes = executor.executed.slice(start).filter((meta) => WRITE_ACTIONS.has(meta.action));
	expect(
		writes.map((meta) => `${meta.action}:${meta.table.name}`),
		'the count writes nothing',
	).toEqual([]);
	return result;
}

describe('MessageDataRepository.countMessagesAfter', () => {
	beforeEach(() => {
		executor = new InMemoryCassandraQueryExecutor();
		setCassandraQueryExecutorForTesting(executor);
		repository = new MessageDataRepository();
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
	});

	it('no_messages_is_zero_with_no_horizon', async () => {
		const channelId = newChannel();
		expect(await count(channelId, null)).toEqual({count: 0, through: null});
		expect(await count(channelId, createMessageID(idIn(3, 1)))).toEqual({count: 0, through: null});
	});

	it('marker_at_the_newest_message_reads_no_message_row', async () => {
		const channelId = newChannel();
		const ids = await post(channelId, 4, 3);
		const newest = ids[2]!;
		const start = executor.executed.length;

		expect(await count(channelId, newest)).toEqual({count: 0, through: newest});

		const reads = executor.executed.slice(start).map((meta) => `${meta.action}:${meta.table.name}`);
		expect(reads).toEqual(['select:channel_state']);
	});

	it('counts_1_99_100_and_150_as_1_99_100_and_100', async () => {
		for (const [posted, expected] of [
			[1, 1],
			[99, 99],
			[100, 100],
			[150, 100],
		] as const) {
			const channelId = newChannel();
			const [marker] = await post(channelId, 4, 1);
			const ids = await post(channelId, 4, posted, 2);
			const start = executor.executed.length;

			expect(await count(channelId, marker!)).toEqual({count: expected, through: ids[ids.length - 1]});

			const messageReads = executor.executed.slice(start).filter((meta) => meta.table.name === 'messages');
			expect(messageReads.length, `${posted} messages are read in one range read`).toBe(1);
			for (const meta of messageReads) {
				expect(meta.columns).toEqual(['message_id']);
				expect(meta.limit).toBeLessThanOrEqual(CAP);
			}
		}
	});

	it('counts_across_three_buckets', async () => {
		const channelId = newChannel();
		const [, marker] = await post(channelId, 4, 2);
		await post(channelId, 4, 2, 10);
		await post(channelId, 6, 3);
		const newest = await post(channelId, 9, 4);

		expect(await count(channelId, marker!)).toEqual({count: 9, through: newest[3]});
	});

	it('counts_everything_without_a_marker', async () => {
		const channelId = newChannel();
		await post(channelId, 4, 2);
		await post(channelId, 6, 3);
		const newest = await post(channelId, 9, 4);

		expect(await count(channelId, null)).toEqual({count: 9, through: newest[3]});
	});

	it('a_deleted_message_is_not_counted', async () => {
		const channelId = newChannel();
		const [marker] = await post(channelId, 4, 1);
		const ids = await post(channelId, 4, 3, 2);
		await new MessageDeletionRepository(repository).deleteMessage(channelId, ids[1]!, AUTHOR_ID);

		expect(await count(channelId, marker!)).toEqual({count: 2, through: ids[2]});
	});

	it('a_deleted_newest_message_gives_zero_and_the_stored_horizon', async () => {
		const channelId = newChannel();
		const [marker, newest] = await post(channelId, 4, 2);
		await new MessageDeletionRepository(repository).deleteMessage(channelId, newest!, AUTHOR_ID);

		expect(await count(channelId, marker!)).toEqual({count: 0, through: marker});
	});

	it('through_is_the_newest_message', async () => {
		const channelId = newChannel();
		const [marker] = await post(channelId, 4, 1);
		const ids = await post(channelId, 5, 2);
		expect((await count(channelId, marker!)).through).toBe(ids[1]);

		// A message the channel state has not caught up with yet: the count reads it and through follows it.
		const unrecorded = createMessageID(idIn(5, 50));
		await upsertOne(Messages.upsertAll(messageRow(channelId, unrecorded)));
		expect(await count(channelId, marker!)).toEqual({count: 3, through: unrecorded});
	});

	it('more_than_max_buckets_answers_the_cap', async () => {
		const channelId = newChannel();
		const [marker] = await post(channelId, 3, 1);
		await post(channelId, 4, 1);
		await post(channelId, 7, 1);
		const newest = await post(channelId, 11, 1);

		expect(await count(channelId, marker!, 2)).toEqual({count: CAP, through: newest[0]});
		expect(await count(channelId, marker!, 4)).toEqual({count: 3, through: newest[0]});
	});

	it('a_cut_bucket_list_reads_no_message', async () => {
		const channelId = newChannel();
		const [marker] = await post(channelId, 3, 1);
		await post(channelId, 4, 1);
		await post(channelId, 7, 1);
		const newest = await post(channelId, 11, 1);
		const start = executor.executed.length;

		expect(await count(channelId, marker!, 2)).toEqual({count: CAP, through: newest[0]});
		const tables = executor.executed.slice(start).map((meta) => meta.table.name);
		expect(tables).not.toContain('messages');
		expect(tables).toContain('channel_message_buckets');
	});
});

describe('MessageDataRepository.getChannelStates', () => {
	beforeEach(() => {
		executor = new InMemoryCassandraQueryExecutor();
		setCassandraQueryExecutorForTesting(executor);
		repository = new MessageDataRepository();
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
	});

	it('reads the states of the channels that have one', async () => {
		const withMessages = newChannel();
		const without = newChannel();
		const ids = await post(withMessages, 4, 2);
		const start = executor.executed.length;

		const states = await repository.getChannelStates([withMessages, without]);

		expect([...states.keys()]).toEqual([withMessages]);
		expect(states.get(withMessages)).toMatchObject({has_messages: true, last_message_id: ids[1]});
		expect(await repository.getChannelStates([])).toEqual(new Map());
		const writes = executor.executed.slice(start).filter((meta) => WRITE_ACTIONS.has(meta.action));
		expect(writes).toEqual([]);
	});
});
