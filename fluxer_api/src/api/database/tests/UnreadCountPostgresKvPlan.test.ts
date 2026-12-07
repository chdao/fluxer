// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID, createMessageID, createUserID, type MessageID} from '@app/api/BrandedTypes';
import {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {getKvMeta} from '@app/api/database/CassandraMetaRegistry';
import {
	type CassandraQueryExecutorForTesting,
	setCassandraQueryExecutorForTesting,
} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, KvQueryMeta, PreparedQuery} from '@app/api/database/CassandraTypes';
import {buildCandidatePlan} from '@app/api/database/PostgresKvQueryExecutor';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {TIMESTAMP_SHIFT} from '@fluxer/snowflake/src/Snowflake';
import * as BucketUtils from '@fluxer/snowflake/src/SnowflakeBuckets';
import {afterEach, beforeEach, describe, expect, test} from 'vitest';

const CAP = 100;

interface Recorded {
	meta: KvQueryMeta;
	params: CassandraParams;
}

/** Delegates to the in-memory executor and keeps every statement the code sends. */
class RecordingExecutor implements CassandraQueryExecutorForTesting {
	readonly inner = new InMemoryCassandraQueryExecutor();
	readonly recorded: Array<Recorded> = [];

	private record(cql: string, params: object, meta: KvQueryMeta | undefined): void {
		const resolved = meta ?? getKvMeta(cql);
		if (!resolved) throw new Error(`statement without kv metadata: ${cql}`);
		this.recorded.push({meta: resolved, params: params as CassandraParams});
	}

	async executeQuery<T = Record<string, unknown>, P extends CassandraParams = CassandraParams>(
		query: PreparedQuery<P>,
	): Promise<Array<T>> {
		this.record(query.cql, query.params, query.kvMeta);
		return this.inner.executeQuery<T>(query);
	}

	async executeBatch(
		queries: Array<{query: string; params: object; meta?: KvQueryMeta}>,
		atomic?: boolean,
	): Promise<void> {
		for (const entry of queries) this.record(entry.query, entry.params, entry.meta);
		await this.inner.executeBatch(queries, atomic);
	}
}

function idIn(bucket: number, seq: number): bigint {
	return (BigInt(bucket) * BucketUtils.SNOWFLAKE_BUCKET_SIZE_MS + BigInt(seq)) << TIMESTAMP_SHIFT;
}

function messageRow(channelId: ChannelID, messageId: MessageID): MessageRow {
	return {
		channel_id: channelId,
		bucket: BucketUtils.makeBucket(messageId),
		message_id: messageId,
		author_id: createUserID(7n),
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

/**
 * A point read, or a range read inside one partition that the executor walks in key order and stops at
 * its LIMIT: the ORDER BY is on the last primary-key column, every other clause pins a leading
 * primary-key column, and the remaining clauses bound that last column.
 */
function expectPlannedWithoutScan(recorded: Recorded): void {
	const {meta, params} = recorded;
	const label = `${meta.action} ${meta.table.name}`;
	expect(meta.action, label).toBe('select');
	let plan: ReturnType<typeof buildCandidatePlan> | undefined;
	expect(() => {
		plan = buildCandidatePlan(meta, params);
	}, label).not.toThrow();
	const kind = plan!.candidates.kind;
	expect(['rowKeys', 'range'], label).toContain(kind);
	if (kind === 'rowKeys') return;

	const primaryKey = meta.table.primaryKey as ReadonlyArray<string>;
	const last = primaryKey[primaryKey.length - 1]!;
	expect(typeof meta.limit === 'number' && Number.isInteger(meta.limit) && meta.limit > 0, `${label} has a LIMIT`).toBe(
		true,
	);
	expect(meta.limit!, `${label} LIMIT`).toBeLessThanOrEqual(CAP + 1);
	expect(meta.orderBy?.col, `${label} walks the last key column`).toBe(last);
	for (const clause of meta.where ?? []) {
		const column = clause.col as string;
		if (column === last) {
			expect(['gt', 'gte', 'lt', 'lte'], `${label} bounds ${column}`).toContain(clause.kind);
		} else {
			expect(primaryKey.slice(0, -1), `${label} pins ${column}`).toContain(column);
			expect(clause.kind, `${label} pins ${column}`).toBe('eq');
		}
	}
}

describe('unread counts on the Postgres key-value backend', () => {
	let recorder: RecordingExecutor;
	beforeEach(() => {
		recorder = new RecordingExecutor();
		setCassandraQueryExecutorForTesting(recorder);
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
	});

	test('unread_count_queries_are_planned_by_postgres_kv', async () => {
		const repository = new MessageDataRepository();
		const busy = createChannelID(idIn(1, 1));
		const quiet = createChannelID(idIn(1, 2));
		const empty = createChannelID(idIn(1, 3));
		const ids: Array<MessageID> = [];
		for (const [bucket, count] of [
			[3, 2],
			[5, 3],
			[8, 120],
		] as const) {
			for (let i = 1; i <= count; i += 1) {
				const id = createMessageID(idIn(bucket, i));
				await repository.upsertMessage(messageRow(busy, id), null);
				ids.push(id);
			}
		}
		const quietMessage = createMessageID(idIn(4, 1));
		await repository.upsertMessage(messageRow(quiet, quietMessage), null);
		recorder.recorded.length = 0;

		await repository.countMessagesAfter(busy, null, CAP, 64);
		await repository.countMessagesAfter(busy, ids[0]!, CAP, 64);
		await repository.countMessagesAfter(busy, ids[2]!, CAP, 64);
		await repository.countMessagesAfter(busy, ids[ids.length - 30]!, CAP, 64);
		await repository.countMessagesAfter(busy, ids[0]!, 10, 2);
		await repository.countMessagesAfter(quiet, quietMessage, CAP, 64);
		await repository.countMessagesAfter(empty, null, CAP, 64);
		await repository.getChannelStates([busy, quiet, empty]);

		const tables = new Set(recorder.recorded.map((entry) => entry.meta.table.name));
		expect([...tables].sort()).toEqual(['channel_message_buckets', 'channel_state', 'messages']);
		const multiKey = recorder.recorded.filter(
			(entry) => entry.meta.table.name === 'channel_state' && (entry.meta.where ?? []).some((c) => c.kind === 'in'),
		);
		expect(multiKey, 'getChannelStates is one multi-key read').toHaveLength(1);
		expect(buildCandidatePlan(multiKey[0]!.meta, multiKey[0]!.params).candidates.kind).toBe('rowKeys');
		for (const entry of recorder.recorded) expectPlannedWithoutScan(entry);
		for (const entry of recorder.recorded.filter((e) => e.meta.table.name === 'messages')) {
			expect(entry.meta.columns).toEqual(['message_id']);
		}
	});
});
