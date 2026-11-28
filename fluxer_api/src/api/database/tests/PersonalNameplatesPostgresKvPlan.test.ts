// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {
	clearPersonalNameplateCacheForTesting,
	forgetPersonalById,
	getPersonalById,
} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {getKvMeta} from '@app/api/database/CassandraMetaRegistry';
import {
	type CassandraQueryExecutorForTesting,
	setCassandraQueryExecutorForTesting,
} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, KvQueryMeta, PreparedQuery} from '@app/api/database/CassandraTypes';
import {buildCandidatePlan, keyFromColumns, PostgresKvQueryExecutor} from '@app/api/database/PostgresKvQueryExecutor';
import type {UserNameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GUILD_MEMBER_COLUMNS, type GuildMemberRow, type GuildRow} from '@app/api/database/types/GuildTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {GuildMembers} from '@app/api/Tables';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {PERSONAL_NAMEPLATES_CEILING, PERSONAL_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {IPostgresClient, PostgresQueryable} from '@pkgs/postgres/src/Client';
import {afterEach, beforeEach, describe, expect, test} from 'vitest';

interface Recorded {
	meta: KvQueryMeta;
	params: CassandraParams;
}

const PERSONAL_TABLES = new Set(['user_nameplates', 'guild_personal_nameplate_wearers']);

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

	reset(): void {
		this.inner.reset();
		this.recorded.length = 0;
	}
}

function expectKeyOrRangeRead(recorded: Recorded): void {
	const {meta, params} = recorded;
	const label = `${meta.action} ${meta.table.name}`;
	if (meta.action === 'upsert' || meta.action === 'insert' || meta.action === 'patch') {
		const pk = (meta.pkColumns ?? meta.table.primaryKey) as ReadonlyArray<string>;
		for (const column of pk) {
			expect(params[column], `${label} binds ${column}`).not.toBeUndefined();
			expect(params[column], `${label} binds ${column}`).not.toBeNull();
		}
		expect(() => keyFromColumns(pk, params as Record<string, unknown>), label).not.toThrow();
		return;
	}
	expect(['select', 'count', 'delete'], label).toContain(meta.action);
	let plan: ReturnType<typeof buildCandidatePlan> | undefined;
	expect(() => {
		plan = buildCandidatePlan(meta, params);
	}, label).not.toThrow();
	expect(['rowKeys', 'range', 'ranges'], label).toContain(plan!.candidates.kind);
}

const GUILD_ID = 1420000000000000001n;
const USER_ID = 1420000000000000100n;
const PERSONAL_ID = 1420000000000000600n;

function slotRow(overrides: Partial<UserNameplateRow> = {}): UserNameplateRow {
	return {
		user_id: USER_ID,
		nameplate_id: PERSONAL_ID,
		slot: 0,
		hash: '1f2e3d4c',
		animated: false,
		size_bytes: 10,
		created_at: new Date('2026-11-28T12:00:00Z'),
		updated_at: new Date('2026-11-28T12:00:00Z'),
		state: 'active',
		version: 1,
		...overrides,
	};
}

function memberRow(): GuildMemberRow {
	return {
		guild_id: createGuildID(GUILD_ID),
		user_id: createUserID(USER_ID),
		joined_at: new Date('2026-11-28T12:00:00Z'),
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
		mention_flags: null,
		nameplate_id: null,
		nameplate_hash: null,
		nameplate_source_guild_id: null,
		name_font_id: null,
		name_font_hash: null,
		version: 1,
	};
}

describe('personal name banners on the Postgres key-value backend', () => {
	let recorder: RecordingExecutor;
	beforeEach(() => {
		recorder = new RecordingExecutor();
		setCassandraQueryExecutorForTesting(recorder);
		clearPersonalNameplateCacheForTesting();
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		clearPersonalNameplateCacheForTesting();
	});

	async function exercisePersonalStatements(): Promise<void> {
		const personal = new PersonalNameplateRepository();
		const nameplates = new NameplateRepository();
		const userId = createUserID(USER_ID);
		const guildId = createGuildID(GUILD_ID);

		await personal.upsertSlot(slotRow());
		await personal.upsertSlot(slotRow({nameplate_id: PERSONAL_ID + 1n, slot: 1, hash: null, state: 'empty'}));
		await personal.listSlots(userId);
		await personal.getSlot(userId, 1);
		await personal.addGuildWearer(guildId, userId, PERSONAL_ID);
		await personal.listGuildWearers(guildId);
		await personal.listGuildWearers(guildId, userId);
		await personal.listGuildWearers(guildId, userId, 7);
		await personal.removeGuildWearer(guildId, userId);
		await personal.deleteAllSlots(userId);

		await nameplates.createPersonalById({
			nameplate_id: PERSONAL_ID,
			guild_id: PERSONAL_SCOPE,
			owner_id: USER_ID,
			slot: 0,
			hash: '1f2e3d4c',
			animated: false,
			available: true,
		});
		await nameplates.setPersonalById(PERSONAL_ID, {hash: 'a_9a8b7c6d', animated: true, available: false});
		await nameplates.getManyById([PERSONAL_ID, PERSONAL_ID + 1n]);
		await getPersonalById(PERSONAL_ID);
		forgetPersonalById(PERSONAL_ID);

		const guilds = new GuildRepository();
		const member = memberRow();
		await guilds.upsertMember(member);
		await guilds.upsertMember({...member, personal_nameplate_id: PERSONAL_ID}, member);
		const current = await guilds.getMember(guildId, userId);
		await guilds.patchMemberIfPresent(current!.toRow(), {personal_nameplate_id: null});
		await guilds.upsertPartial(guildId, {nameplate_flags: 1} as Partial<GuildRow>);
		await guilds.findUnique(guildId);
	}

	test('personal_queries_are_planned_by_postgres_kv', async () => {
		await exercisePersonalStatements();

		for (const table of PERSONAL_TABLES) {
			expect(
				recorder.recorded.some((entry) => entry.meta.table.name === table),
				`${table} is exercised`,
			).toBe(true);
		}
		const byId = recorder.recorded.filter((entry) => entry.meta.table.name === 'guild_nameplates_by_id');
		expect(byId.some((entry) => entry.meta.action === 'upsert')).toBe(true);
		expect(byId.some((entry) => entry.meta.action === 'patch')).toBe(true);
		expect(byId.some((entry) => entry.meta.action === 'select')).toBe(true);
		for (const entry of recorder.recorded) expectKeyOrRangeRead(entry);

		const memberPatches = recorder.recorded.filter(
			(entry) => entry.meta.table.name === 'guild_members' && entry.meta.action === 'patch',
		);
		expect(memberPatches.some((entry) => entry.params.personal_nameplate_id === PERSONAL_ID)).toBe(true);
		const guildPatches = recorder.recorded.filter(
			(entry) => entry.meta.table.name === 'guilds' && entry.meta.action === 'patch',
		);
		expect(guildPatches.some((entry) => entry.params.nameplate_flags === 1)).toBe(true);
	});

	test('every_partition_read_has_a_limit', async () => {
		await exercisePersonalStatements();
		const reads = recorder.recorded.filter(
			(entry) => PERSONAL_TABLES.has(entry.meta.table.name) && entry.meta.action === 'select',
		);
		expect(reads.length).toBeGreaterThanOrEqual(5);
		for (const entry of reads) {
			expect(typeof entry.meta.limit, `select ${entry.meta.table.name} has a limit`).toBe('number');
			expect(entry.meta.limit!).toBeGreaterThan(0);
		}
		const slotReads = reads.filter((entry) => entry.meta.table.name === 'user_nameplates');
		for (const entry of slotReads) expect(entry.meta.limit).toBe(PERSONAL_NAMEPLATES_CEILING);
	});
});

interface Sent {
	text: string;
	values: Array<unknown>;
}

/** A Postgres client that records the SQL the key-value executor sends; it holds no rows. */
class RecordingPostgres implements IPostgresClient {
	readonly sent: Array<Sent> = [];

	async query<T>(text: string, values: Array<unknown> = []): Promise<T> {
		this.sent.push({text, values});
		return {rows: [], rowCount: 1, command: '', oid: 0, fields: []} as unknown as T;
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

/** The column list of `guild_members` before personal banners: what an old API pod writes. */
const OLD_MEMBER_COLUMNS = GUILD_MEMBER_COLUMNS.filter((column) => column !== 'personal_nameplate_id');

/**
 * A whole-row upsert of `guild_members` as old code sends it: its statement names only the columns it knows,
 * and its row object has no `personal_nameplate_id` at all.
 */
function oldShapeMemberUpsert(row: Omit<GuildMemberRow, 'personal_nameplate_id'>): PreparedQuery {
	const params: CassandraParams = {};
	for (const column of OLD_MEMBER_COLUMNS) {
		params[column] = (row as Record<string, unknown>)[column] as CassandraParams[string];
	}
	const cql = `INSERT INTO guild_members (${OLD_MEMBER_COLUMNS.join(', ')}) VALUES (${OLD_MEMBER_COLUMNS.map((column) => `:${column}`).join(', ')});`;
	return {
		cql,
		params,
		kvMeta: {
			action: 'upsert',
			table: {
				name: GuildMembers.name,
				columns: OLD_MEMBER_COLUMNS,
				primaryKey: GuildMembers.primaryKey as ReadonlyArray<string>,
				partitionKey: GuildMembers.partitionKey as ReadonlyArray<string>,
			},
		},
	};
}

describe('rollback: a member write from old code', () => {
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
	});

	/**
	 * Two halves. The in-memory executor implements the key-value backend's merge (`{...stored, ...incoming}`),
	 * so it shows the column surviving end to end. `PostgresKvQueryExecutor` with a recording client shows that
	 * production sends the same old-shape write as a merging upsert (`kv.row_data || EXCLUDED.row_data`) whose
	 * row data does not name the column, so Postgres keeps the stored value.
	 */
	test('old_shape_member_upsert_keeps_personal_column', async () => {
		const memory = new InMemoryCassandraQueryExecutor();
		setCassandraQueryExecutorForTesting(memory);
		const guilds = new GuildRepository();
		const member = memberRow();
		await guilds.upsertMember({...member, personal_nameplate_id: PERSONAL_ID});
		expect((await guilds.getMember(member.guild_id, member.user_id))?.personalNameplateId).toBe(PERSONAL_ID);

		const {personal_nameplate_id: _dropped, ...oldShape} = {...member, nick: 'Old pod', version: 2};
		await memory.executeQuery(oldShapeMemberUpsert(oldShape));
		const afterOldWrite = await guilds.getMember(member.guild_id, member.user_id);
		expect(afterOldWrite?.nickname).toBe('Old pod');
		expect(afterOldWrite?.personalNameplateId).toBe(PERSONAL_ID);

		const pg = new RecordingPostgres();
		const executor = new PostgresKvQueryExecutor(pg);
		await executor.executeQuery(oldShapeMemberUpsert(oldShape));
		const upserts = pg.sent.filter((entry) => /^\s*INSERT\b/i.test(entry.text) && entry.values[0] === 'guild_members');
		expect(upserts).toHaveLength(1);
		expect(upserts[0]!.text).toContain('kv.row_data || EXCLUDED.row_data');
		const rowData = JSON.parse(upserts[0]!.values[3] as string) as Record<string, unknown>;
		expect(rowData.nick).toBe('Old pod');
		expect(rowData).not.toHaveProperty('personal_nameplate_id');
	});
});
