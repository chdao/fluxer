// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {setCassandraQueryExecutorForTesting} from '@app/api/database/CassandraQueryExecution';
import {PostgresKvQueryExecutor} from '@app/api/database/PostgresKvQueryExecutor';
import type {GuildMemberRow} from '@app/api/database/types/GuildTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {IPostgresClient, PostgresQueryable} from '@pkgs/postgres/src/Client';
import type {QueryResult, QueryResultRow} from 'pg';
import {afterEach, describe, expect, test} from 'vitest';

interface Sent {
	text: string;
	values: Array<unknown>;
}

/**
 * A Postgres client that records the SQL the key-value executor sends and answers as a database whose
 * `guild_members` row is either present or already deleted. Only the statement shapes matter here.
 */
class RecordingPostgres implements IPostgresClient {
	readonly sent: Array<Sent> = [];

	constructor(private readonly rowPresent: boolean) {}

	async query<T extends QueryResultRow = QueryResultRow>(text: string, values: Array<unknown> = []) {
		this.sent.push({text, values});
		const isUpdate = /^\s*UPDATE\b/i.test(text);
		const isInsert = /^\s*INSERT\b/i.test(text);
		const rowCount = isUpdate ? (this.rowPresent ? 1 : 0) : isInsert ? 1 : 0;
		return {rows: [], rowCount, command: '', oid: 0, fields: []} as unknown as QueryResult<T>;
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

const GUILD = createGuildID(1420000000000000100n);
const USER = createUserID(1420000000000000200n);

function memberRow(): GuildMemberRow {
	return {
		guild_id: GUILD,
		user_id: USER,
		joined_at: new Date('2026-11-25T12:00:00Z'),
		nick: null,
		avatar_hash: null,
		banner_hash: null,
		bio: null,
		pronouns: null,
		accent_color: null,
		join_source_type: null,
		source_invite_code: null,
		inviter_id: null,
		deaf: false,
		mute: false,
		communication_disabled_until: null,
		role_ids: null,
		is_premium_sanitized: null,
		temporary: null,
		profile_flags: null,
		version: 3,
	};
}

const COSMETICS = {nameplate_id: 1420000000000000501n, nameplate_hash: '1f2e3d4c', nameplate_source_guild_id: 0n};

function writesTo(sent: ReadonlyArray<Sent>, table: string): Array<Sent> {
	return sent.filter((entry) => !/^\s*SELECT\b/i.test(entry.text) && entry.values[0] === table);
}

/**
 * On the Postgres key-value backend an ordinary column patch is `INSERT … ON CONFLICT DO UPDATE`, so it writes
 * a missing row. A cosmetics member write must never do that (S1 in charles/fluxer-native#1430): it is an
 * `UPDATE … WHERE` guarded by the version that was read, and it never writes `guild_members_by_user_id`.
 */
describe('Member cosmetics writes on the Postgres key-value executor', () => {
	afterEach(() => {
		setCassandraQueryExecutorForTesting(null);
	});

	test('a_cosmetics_write_to_a_deleted_member_inserts_nothing', async () => {
		const pg = new RecordingPostgres(false);
		setCassandraQueryExecutorForTesting(new PostgresKvQueryExecutor(pg));
		const written = await new GuildRepository().patchMemberIfPresent(memberRow(), COSMETICS);
		expect(written).toBeNull();
		const memberWrites = writesTo(pg.sent, 'guild_members');
		expect(memberWrites.length).toBeGreaterThan(0);
		for (const write of memberWrites) {
			expect(write.text).toMatch(/^\s*UPDATE\b/i);
			expect(write.text).not.toMatch(/INSERT/i);
		}
		expect(writesTo(pg.sent, 'guild_members_by_user_id')).toEqual([]);
	});

	test('a_cosmetics_write_to_a_present_member_is_one_guarded_update', async () => {
		const pg = new RecordingPostgres(true);
		setCassandraQueryExecutorForTesting(new PostgresKvQueryExecutor(pg));
		const written = await new GuildRepository().patchMemberIfPresent(memberRow(), COSMETICS);
		expect(written?.nameplateId).toBe(COSMETICS.nameplate_id);
		expect(written?.version).toBe(4);
		const memberWrites = writesTo(pg.sent, 'guild_members');
		expect(memberWrites).toHaveLength(1);
		expect(memberWrites[0]!.text).toMatch(/^\s*UPDATE\b/i);
		// Guarded by the version read under the member write lock.
		expect(memberWrites[0]!.values).toContain('version');
		expect(memberWrites[0]!.values).toContain('3');
		expect(writesTo(pg.sent, 'guild_members_by_user_id')).toEqual([]);
	});
});
