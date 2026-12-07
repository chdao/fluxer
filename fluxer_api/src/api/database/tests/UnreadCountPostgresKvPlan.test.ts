// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID, createMessageID, createUserID, type MessageID} from '@app/api/BrandedTypes';
import {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {getKvMeta} from '@app/api/database/CassandraMetaRegistry';
import {
	type CassandraQueryExecutorForTesting,
	setCassandraQueryExecutorForTesting,
} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, KvQueryMeta, PreparedQuery} from '@app/api/database/CassandraTypes';
import {buildCandidatePlan, keyFromColumns, PostgresKvQueryExecutor} from '@app/api/database/PostgresKvQueryExecutor';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {TIMESTAMP_SHIFT} from '@fluxer/snowflake/src/Snowflake';
import * as BucketUtils from '@fluxer/snowflake/src/SnowflakeBuckets';
import type {IPostgresClient, PostgresQueryable} from '@pkgs/postgres/src/Client';
import {afterEach, beforeEach, describe, expect, test} from 'vitest';

const CAP = 100;

interface Recorded {
	cql: string;
	meta: KvQueryMeta;
	params: CassandraParams;
	/** What the in-memory executor answered (reads only). */
	rows?: Array<Record<string, unknown>>;
}

/** Delegates to the in-memory executor and keeps every statement the code sends. */
class RecordingExecutor implements CassandraQueryExecutorForTesting {
	readonly inner = new InMemoryCassandraQueryExecutor();
	readonly recorded: Array<Recorded> = [];

	private record(cql: string, params: object, meta: KvQueryMeta | undefined): Recorded {
		const resolved = meta ?? getKvMeta(cql);
		if (!resolved) throw new Error(`statement without kv metadata: ${cql}`);
		const entry: Recorded = {cql, meta: resolved, params: params as CassandraParams};
		this.recorded.push(entry);
		return entry;
	}

	async executeQuery<T = Record<string, unknown>, P extends CassandraParams = CassandraParams>(
		query: PreparedQuery<P>,
	): Promise<Array<T>> {
		const entry = this.record(query.cql, query.params, query.kvMeta);
		const rows = await this.inner.executeQuery<T>(query);
		entry.rows = rows as Array<Record<string, unknown>>;
		return rows;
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
		for (const entry of recorder.recorded.filter((e) => e.meta.table.name !== 'messages')) {
			expect(entry.meta.keyOnly, `${entry.meta.table.name} reads whole rows`).toBeUndefined();
		}
		for (const entry of recorder.recorded.filter((e) => e.meta.table.name === 'messages')) {
			expect(entry.meta.columns).toEqual(['message_id']);
			expect(entry.meta.keyOnly, 'the unread count opts in to the key-only read').toBe(true);
		}
	});
});

interface StoredMessageKey {
	channel_id: bigint;
	bucket: number;
	message_id: bigint;
}

const MESSAGE_KEY = ['channel_id', 'bucket', 'message_id'];
const SORT_ID_BOUNDS: Record<string, (id: bigint, bound: bigint) => boolean> = {
	'<': (id, bound) => id < bound,
	'<=': (id, bound) => id <= bound,
	'>': (id, bound) => id > bound,
	'>=': (id, bound) => id >= bound,
};

function compareIds(a: bigint, b: bigint): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}
const ORDERED_SELECT =
	/^SELECT (kv\.row_key(?:, kv\.row_data)?) FROM \S+ kv WHERE kv\.table_name = \$1 AND kv\.row_key COLLATE "C" >= \$2 AND kv\.row_key COLLATE "C" < \$3/;

/**
 * A Postgres client for `PostgresKvQueryExecutor` that holds the keys of some `messages` rows and answers its
 * ordered-walk statements over them (the row-key range, the `sort_id` bounds, the order and the LIMIT); every
 * other statement gets no rows. It records the SQL it is sent.
 */
class MessageKeysPostgres implements IPostgresClient {
	readonly sent: Array<{text: string; values: Array<unknown>}> = [];

	constructor(private readonly stored: ReadonlyArray<{key: string; messageId: bigint; row: StoredMessageKey | null}>) {}

	async query<T>(text: string, values: Array<unknown> = []): Promise<T> {
		this.sent.push({text, values});
		const answer = (rows: Array<unknown>) => ({rows, rowCount: rows.length, command: '', oid: 0, fields: []}) as T;
		if (text.includes(' AS mixed')) return answer([{mixed: false, unsorted: false}]);
		const select = ORDERED_SELECT.exec(text);
		if (!select || values[0] !== 'messages') return answer([]);
		const [, lower, upper, limit] = values as [string, string, string, number];
		let matched = this.stored.filter((entry) => entry.key >= lower && entry.key < upper);
		for (const bound of text.matchAll(/kv\.sort_id (<=|>=|<|>) \$(\d+)::bigint/g)) {
			const value = BigInt(String(values[Number(bound[2]) - 1]));
			const keep = SORT_ID_BOUNDS[bound[1]!]!;
			matched = matched.filter(({messageId}) => keep(messageId, value));
		}
		const direction = text.includes('ORDER BY kv.sort_id DESC') ? -1 : 1;
		matched = [...matched].sort((a, b) => direction * compareIds(a.messageId, b.messageId));
		const withData = select[1]!.includes('row_data');
		return answer(
			matched.slice(0, limit).map((entry) =>
				withData
					? {
							row_key: entry.key,
							row_data: entry.row && {
								channel_id: {__fluxer_type: 'bigint', value: entry.row.channel_id.toString()},
								bucket: entry.row.bucket,
								message_id: {__fluxer_type: 'bigint', value: entry.row.message_id.toString()},
							},
						}
					: {row_key: entry.key},
			),
		);
	}

	async connect(): Promise<void> {}
	async shutdown(): Promise<void> {}
	async transaction<T>(fn: (client: PostgresQueryable) => Promise<T>): Promise<T> {
		return fn(this);
	}
	async session<T>(fn: (client: PostgresQueryable) => Promise<T>): Promise<T> {
		return fn(this);
	}
	kvTable(): string {
		return 'kv';
	}
}

function storedKey(row: StoredMessageKey) {
	return {key: keyFromColumns(MESSAGE_KEY, row as unknown as Record<string, unknown>), messageId: row.message_id, row};
}

describe('unread counts read message ids only on the Postgres key-value backend', () => {
	let recorder: RecordingExecutor;
	beforeEach(() => {
		recorder = new RecordingExecutor();
		setCassandraQueryExecutorForTesting(recorder);
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
	});

	/** The `messages` statements a few counts send, with the in-memory answers, and the keys of the rows. */
	async function countStatements(): Promise<{statements: Array<Recorded>; keys: Array<StoredMessageKey>}> {
		const repository = new MessageDataRepository();
		const channel = createChannelID(idIn(1, 7));
		const keys: Array<StoredMessageKey> = [];
		const ids: Array<MessageID> = [];
		for (const [bucket, count] of [
			[3, 2],
			[5, 3],
			[8, 120],
		] as const) {
			for (let i = 1; i <= count; i += 1) {
				const id = createMessageID(idIn(bucket, i));
				await repository.upsertMessage(messageRow(channel, id), null);
				keys.push({channel_id: channel, bucket: BucketUtils.makeBucket(id), message_id: id});
				ids.push(id);
			}
		}
		recorder.recorded.length = 0;
		await repository.countMessagesAfter(channel, null, CAP, 64);
		await repository.countMessagesAfter(channel, ids[0]!, CAP, 64);
		await repository.countMessagesAfter(channel, ids[3]!, CAP, 64);
		await repository.countMessagesAfter(channel, ids[ids.length - 30]!, CAP, 64);
		const statements = recorder.recorded.filter((entry) => entry.meta.table.name === 'messages');
		expect(statements.length).toBeGreaterThanOrEqual(4);
		return {statements, keys};
	}

	test('unread_count_message_reads_select_no_row_data', async () => {
		const {statements, keys} = await countStatements();
		for (const statement of statements) {
			const pg = new MessageKeysPostgres(keys.map(storedKey));
			const rows = await new PostgresKvQueryExecutor(pg).executeQuery<Record<string, unknown>>({
				cql: statement.cql,
				params: statement.params,
				kvMeta: statement.meta,
			});
			// The same answer as the in-memory backend, message ids only.
			expect(rows).toEqual(statement.rows);
			const reads = pg.sent.filter((entry) => ORDERED_SELECT.test(entry.text));
			expect(reads.length, 'one ordered walk').toBeGreaterThanOrEqual(1);
			for (const entry of pg.sent) expect(entry.text).not.toContain('row_data');
		}
	});

	test('a_read_that_needs_more_than_the_key_still_reads_row_data', async () => {
		const {statements, keys} = await countStatements();
		const statement = statements[0]!;
		const pg = new MessageKeysPostgres(keys.map(storedKey));
		await new PostgresKvQueryExecutor(pg).executeQuery({
			cql: statement.cql,
			params: statement.params,
			kvMeta: {...statement.meta, columns: ['message_id', 'content']},
		});
		const reads = pg.sent.filter((entry) => ORDERED_SELECT.test(entry.text));
		expect(reads.length).toBeGreaterThanOrEqual(1);
		for (const entry of reads) expect(entry.text).toMatch(/^SELECT kv\.row_key, kv\.row_data FROM/);
	});

	test('a_row_key_that_does_not_decode_falls_back_to_whole_rows', async () => {
		const {statements, keys} = await countStatements();
		const statement = statements[0]!;
		const newest = keys[keys.length - 1]!;
		const broken = {
			key: `${keyFromColumns(MESSAGE_KEY.slice(0, 2), newest as unknown as Record<string, unknown>)}\u001f{not json`,
			messageId: newest.message_id + 1n,
			row: {...newest, message_id: newest.message_id + 1n},
		};
		const pg = new MessageKeysPostgres([...keys.map(storedKey), broken]);
		const rows = await new PostgresKvQueryExecutor(pg).executeQuery<{message_id: bigint}>({
			cql: statement.cql,
			params: statement.params,
			kvMeta: statement.meta,
		});
		expect(rows[0]?.message_id, 'the whole-row read sees the row').toBe(broken.messageId);
		const keyOnly = pg.sent.filter((entry) => entry.text.startsWith('SELECT kv.row_key FROM'));
		expect(keyOnly.length, 'the key-only walk ran first').toBeGreaterThanOrEqual(1);
		expect(
			pg.sent.some((entry) => entry.text.includes('kv.row_data') && !entry.text.startsWith('SELECT kv.row_key FROM')),
			'then whole rows were read',
		).toBe(true);
	});
});
