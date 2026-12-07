// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createChannelID, createGuildID, createUserID} from '@app/api/BrandedTypes';
import {getKvMeta} from '@app/api/database/CassandraMetaRegistry';
import type {PreparedQuery} from '@app/api/database/CassandraTypes';
import {PostgresKvQueryExecutor} from '@app/api/database/PostgresKvQueryExecutor';
import {
	ChannelMessageBuckets,
	ChannelPins,
	ChannelsByGuild,
	GuildMembersByUserId,
	Messages,
	UserDmHistory,
} from '@app/api/Tables';
import type {IPostgresClient, PostgresQueryable} from '@pkgs/postgres/src/Client';
import {describe, expect, test} from 'vitest';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
/**
 * The SQL text and statement name each statement below sent on `origin/main` (92fbde20e), before unread counts:
 * recorded by running this file's statements against that commit.
 */
const ORIGIN_MAIN_SQL = JSON.parse(
	fs.readFileSync(path.join(THIS_DIR, 'fixtures/PostgresKvSelectSqlOriginMain.json'), 'utf8'),
) as Record<string, Array<{text: string; name: string}>>;

/** Records what the executor sends; answers the ordered walk's probe, and no rows to everything else. */
class RecordingPostgres implements IPostgresClient {
	readonly sent: Array<{text: string; name: unknown}> = [];

	async query<T>(text: string, _values: Array<unknown> = [], name?: unknown): Promise<T> {
		this.sent.push({text, name});
		const rows = text.includes(' AS mixed') ? [{mixed: false, unsorted: false}] : [];
		return {rows, rowCount: rows.length, command: '', oid: 0, fields: []} as T;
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

async function sentFor(statement: PreparedQuery): Promise<Array<{text: string; name: unknown}>> {
	const pg = new RecordingPostgres();
	await new PostgresKvQueryExecutor(pg).executeQuery(statement);
	return pg.sent;
}

const CHANNEL = createChannelID(1234567890123456789n);

/**
 * Existing selects, built as the repositories build them: the bucket index reads of `MessageDataRepository` and
 * `MessageDeletionRepository` (key columns only), a message read, and reads of tables whose columns are all key
 * columns. None opts in to the key-only read.
 */
const EXISTING_STATEMENTS: Record<string, PreparedQuery> = {
	bucketIndexDesc: ChannelMessageBuckets.select({
		columns: ['bucket'],
		where: [
			ChannelMessageBuckets.where.eq('channel_id'),
			ChannelMessageBuckets.where.gte('bucket', 'min_bucket'),
			ChannelMessageBuckets.where.lte('bucket', 'max_bucket'),
		],
		orderBy: {col: 'bucket', direction: 'DESC'},
		limit: 65,
	}).bind({channel_id: CHANNEL, min_bucket: 100, max_bucket: 400}),
	bucketIndexAsc: ChannelMessageBuckets.select({
		columns: ['bucket'],
		where: [ChannelMessageBuckets.where.eq('channel_id'), ChannelMessageBuckets.where.gte('bucket', 'min_bucket')],
		orderBy: {col: 'bucket', direction: 'ASC'},
		limit: 200,
	}).bind({channel_id: CHANNEL, min_bucket: 100}),
	deletionListBucketsDesc: ChannelMessageBuckets.select({
		columns: ['bucket'],
		where: ChannelMessageBuckets.where.eq('channel_id'),
		orderBy: {col: 'bucket', direction: 'DESC'},
		limit: 25,
	}).bind({channel_id: CHANNEL}),
	deletionLatestMessageIdInBucket: Messages.select({
		columns: ['message_id'],
		where: [Messages.where.eq('channel_id'), Messages.where.eq('bucket')],
		orderBy: {col: 'message_id', direction: 'DESC'},
		limit: 1,
	}).bind({channel_id: CHANNEL, bucket: 300}),
	deletionHasAnyMessageInBucket: Messages.select({
		columns: ['message_id'],
		where: [Messages.where.eq('channel_id'), Messages.where.eq('bucket')],
		limit: 1,
	}).bind({channel_id: CHANNEL, bucket: 300}),
	messagesLatestFullRow: Messages.select({
		where: [Messages.where.eq('channel_id'), Messages.where.eq('bucket')],
		orderBy: {col: 'message_id', direction: 'DESC'},
		limit: 50,
	}).bind({channel_id: CHANNEL, bucket: 300}),
	allKeyGuildChannels: ChannelsByGuild.select({where: ChannelsByGuild.where.eq('guild_id')}).bind({
		guild_id: createGuildID(42n),
	}),
	allKeyUserGuilds: GuildMembersByUserId.select({
		columns: ['guild_id'],
		where: GuildMembersByUserId.where.eq('user_id'),
	}).bind({user_id: createUserID(7n)}),
	allKeyPinsOrdered: ChannelPins.select({
		where: [ChannelPins.where.eq('channel_id'), ChannelPins.where.lt('pinned_timestamp', 'before_pinned_timestamp')],
		orderBy: {col: 'pinned_timestamp', direction: 'DESC'},
		limit: 51,
	}).bind({channel_id: CHANNEL, before_pinned_timestamp: new Date('2026-01-01T00:00:00Z')}),
	allKeyOrderedWalk: UserDmHistory.select({
		where: UserDmHistory.where.eq('user_id'),
		orderBy: {col: 'channel_id', direction: 'DESC'},
		limit: 10,
	}).bind({user_id: createUserID(7n)}),
};

describe('the key-only read of the Postgres key-value backend is opt-in', () => {
	test('existing_selects_send_the_same_sql_as_origin_main', async () => {
		expect(Object.keys(ORIGIN_MAIN_SQL).sort()).toEqual(Object.keys(EXISTING_STATEMENTS).sort());
		for (const [label, statement] of Object.entries(EXISTING_STATEMENTS)) {
			const sent = await sentFor(statement);
			expect(sent, label).toEqual(ORIGIN_MAIN_SQL[label]);
			for (const entry of sent) {
				expect(String(entry.name), `${label} statement name`).not.toMatch(/_keys$/);
				if (entry.text.startsWith('SELECT kv.row_key')) {
					expect(entry.text, `${label} reads whole rows`).toMatch(/^SELECT kv\.row_key, kv\.row_data FROM/);
				}
			}
		}
	});

	test('an_opted_in_select_reads_keys_only_under_its_own_statement_name', async () => {
		const optedIn = Messages.select({
			columns: ['message_id'],
			where: [Messages.where.eq('channel_id'), Messages.where.eq('bucket')],
			orderBy: {col: 'message_id', direction: 'DESC'},
			limit: 1,
			keyOnly: true,
		});
		const sent = await sentFor(optedIn.bind({channel_id: CHANNEL, bucket: 300}));
		const walk = sent.filter((entry) => entry.text.startsWith('SELECT kv.row_key'));
		expect(walk.length).toBeGreaterThanOrEqual(1);
		for (const entry of walk) {
			expect(entry.text).toMatch(/^SELECT kv\.row_key FROM/);
			expect(entry.name).toBe('kv_ordered_messages_desc_keys');
		}

		// The same CQL text as `MessageDeletionRepository`'s latest-message read: the registry (looked up by CQL)
		// keeps the whole-row meta, and that read still sends the SQL it sent before.
		expect(optedIn.cql).toBe(EXISTING_STATEMENTS.deletionLatestMessageIdInBucket!.cql);
		expect(getKvMeta(optedIn.cql)?.keyOnly).toBeUndefined();
		expect(await sentFor(EXISTING_STATEMENTS.deletionLatestMessageIdInBucket!)).toEqual(
			ORIGIN_MAIN_SQL.deletionLatestMessageIdInBucket,
		);
	});

	test('key_only_is_refused_for_a_select_that_needs_more_than_the_key', () => {
		expect(() =>
			Messages.select({
				columns: ['message_id', 'content'],
				where: [Messages.where.eq('channel_id'), Messages.where.eq('bucket')],
				keyOnly: true,
			}),
		).toThrow(/keyOnly/);
		expect(() =>
			Messages.select({where: [Messages.where.eq('channel_id'), Messages.where.eq('bucket')], keyOnly: true}),
		).toThrow(/keyOnly/);
	});
});
