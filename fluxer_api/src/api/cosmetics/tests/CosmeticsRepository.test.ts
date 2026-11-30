// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {
	clearPersonalNameplateCacheForTesting,
	forgetPersonalById,
	getPersonalById,
	personalNameplateCacheSizeForTesting,
	primePersonalById,
	setPersonalNameplateCacheClockForTesting,
} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {setCassandraQueryExecutorForTesting, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, PreparedQuery} from '@app/api/database/CassandraTypes';
import {
	type CosmeticFontRow,
	GUILD_PERSONAL_WEARER_COLUMNS,
	type GuildPersonalWearerRow,
	type NameplateByIdRow,
	type NameplateRow,
	USER_NAMEPLATE_COLUMNS,
	type UserNameplateRow,
	type UserNameplateState,
	type WearerKey,
} from '@app/api/database/types/CosmeticsTypes';
import {GUILD_COLUMNS, GUILD_MEMBER_COLUMNS, type GuildRow} from '@app/api/database/types/GuildTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {addMemberRole, createRole, setupTestGuildWithMembers, updateMember} from '@app/api/guild/tests/GuildTestUtils';
import {Guild} from '@app/api/models/Guild';
import {GuildNameplatesById, GuildPersonalNameplateWearers, Guilds, UserNameplates} from '@app/api/Tables';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {
	INSTANCE_SCOPE,
	PERSONAL_NAMEPLATE_CACHE_MAX,
	PERSONAL_NAMEPLATE_CACHE_TTL_MS,
	PERSONAL_NAMEPLATES_CEILING,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

const GUILD_ID = 1420000000000000001n;
const OTHER_GUILD_ID = 1420000000000000002n;
const CREATOR_ID = 1420000000000000100n;
const NAMEPLATE_ID = 1420000000000000500n;
const FONT_ID = 1420000000000000700n;
const PERSONAL_ID = 1420000000000000600n;
const OWNER_ID = 1420000000000000200n;

function nameplateRow(overrides: Partial<NameplateRow> = {}): NameplateRow {
	return {
		guild_id: GUILD_ID,
		nameplate_id: NAMEPLATE_ID,
		name: 'Aurora',
		hash: 'a_1f2e3d4c',
		animated: true,
		size_bytes: 123_456,
		creator_id: CREATOR_ID,
		created_at: new Date('2026-11-25T12:00:00Z'),
		available: true,
		version: 1,
		...overrides,
	};
}

function fontRow(overrides: Partial<CosmeticFontRow> = {}): CosmeticFontRow {
	return {
		scope: INSTANCE_SCOPE,
		font_id: FONT_ID,
		display_name: 'Cosmetics Sans',
		family: 'Cosmetics Sans',
		hash: '9a8b7c6d',
		format: 'ttf',
		size_bytes: 40_000,
		licence: 'OFL-1.1',
		licence_url: 'https://openfontlicense.org',
		attribution: 'The Cosmetics Sans authors',
		created_at: new Date('2026-11-25T12:00:00Z'),
		available: true,
		version: 1,
		...overrides,
	};
}

function wearerKeys(count: number): Array<WearerKey> {
	const keys: Array<WearerKey> = [];
	for (let index = 0; index < count; index++) {
		// Spread wearers over three guilds so pages cross guild boundaries.
		const guildId = 1420000000000001000n + BigInt(index % 3);
		keys.push({guild_id: guildId, user_id: 1420000000000002000n + BigInt(index)});
	}
	return keys;
}

function keyString(key: WearerKey): string {
	return `${key.guild_id}:${key.user_id}`;
}

async function pageAll<T extends WearerKey>(
	fetchPage: (after: WearerKey | undefined) => Promise<Array<T>>,
): Promise<Array<Array<T>>> {
	const pages: Array<Array<T>> = [];
	let after: WearerKey | undefined;
	for (;;) {
		const page = await fetchPage(after);
		if (page.length === 0) break;
		pages.push(page);
		const last = page[page.length - 1]!;
		after = {guild_id: last.guild_id, user_id: last.user_id};
		if (pages.length > 100) throw new Error('paging does not terminate');
	}
	return pages;
}

describe('NameplateRepository', () => {
	const repository = new NameplateRepository();

	test('nameplate_rows_round_trip_in_both_tables', async () => {
		const row = nameplateRow();
		await repository.create(row);
		expect(await repository.listByGuild(GUILD_ID)).toEqual([row]);
		expect(await repository.get(GUILD_ID, NAMEPLATE_ID)).toEqual(row);
		expect(await repository.getById(NAMEPLATE_ID)).toEqual({
			nameplate_id: NAMEPLATE_ID,
			guild_id: GUILD_ID,
			owner_id: null,
			slot: null,
			hash: 'a_1f2e3d4c',
			animated: true,
			available: true,
		});
		expect(await repository.listByGuild(OTHER_GUILD_ID)).toEqual([]);
		expect(await repository.getById(NAMEPLATE_ID + 1n)).toBeNull();
	});

	test('instance banners live in partition 0', async () => {
		const row = nameplateRow({guild_id: INSTANCE_SCOPE, nameplate_id: NAMEPLATE_ID + 9n});
		await repository.create(row);
		expect(await repository.listByGuild(INSTANCE_SCOPE)).toEqual([row]);
		expect((await repository.getById(NAMEPLATE_ID + 9n))?.guild_id).toBe(0n);
	});

	test('rename, markUnavailable and delete touch the right rows', async () => {
		await repository.create(nameplateRow());
		const renamed = await repository.rename(GUILD_ID, NAMEPLATE_ID, 'Borealis');
		expect(renamed?.name).toBe('Borealis');
		expect(renamed?.version).toBe(2);
		expect((await repository.listByGuild(GUILD_ID))[0]?.name).toBe('Borealis');
		expect(await repository.rename(GUILD_ID, NAMEPLATE_ID + 1n, 'Ghost')).toBeNull();
		expect(await repository.listByGuild(GUILD_ID)).toHaveLength(1);

		await repository.markUnavailable(GUILD_ID, NAMEPLATE_ID);
		expect((await repository.get(GUILD_ID, NAMEPLATE_ID))?.available).toBe(false);
		expect((await repository.getById(NAMEPLATE_ID))?.available).toBe(false);
		await repository.markUnavailable(GUILD_ID, NAMEPLATE_ID + 1n);
		expect(await repository.getById(NAMEPLATE_ID + 1n)).toBeNull();

		await repository.delete(GUILD_ID, NAMEPLATE_ID);
		expect(await repository.listByGuild(GUILD_ID)).toEqual([]);
		expect(await repository.getById(NAMEPLATE_ID)).toBeNull();
	});

	test('wearers_page_by_100', async () => {
		const keys = wearerKeys(250);
		for (const key of keys) {
			await repository.addWearer(NAMEPLATE_ID, key.guild_id, key.user_id);
		}
		await repository.addWearer(NAMEPLATE_ID + 1n, GUILD_ID, CREATOR_ID);
		expect(await repository.countWearers(NAMEPLATE_ID)).toBe(250);

		const pages = await pageAll((after) => repository.listWearers(NAMEPLATE_ID, after));
		expect(pages.map((page) => page.length)).toEqual([100, 100, 50]);
		const seen = pages.flat().map(keyString);
		expect(new Set(seen).size).toBe(250);
		expect(new Set(seen)).toEqual(new Set(keys.map(keyString)));
		for (const row of pages.flat()) expect(row.nameplate_id).toBe(NAMEPLATE_ID);

		const smallPages = await pageAll((after) => repository.listWearers(NAMEPLATE_ID, after, 7));
		expect(smallPages.flat().map(keyString)).toEqual(seen);
	});

	test('removeWearer removes exactly one wearer', async () => {
		await repository.addWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID);
		await repository.addWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID + 1n);
		await repository.addWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID);
		expect(await repository.countWearers(NAMEPLATE_ID)).toBe(2);
		await repository.removeWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID);
		expect(await repository.listWearers(NAMEPLATE_ID)).toEqual([
			{nameplate_id: NAMEPLATE_ID, guild_id: GUILD_ID, user_id: CREATOR_ID + 1n},
		]);
	});
});

interface TargetSchemaTable {
	name: string;
	columns: Array<{name: string; type: string}>;
	primary_key: string;
}

function targetSchemaTable(name: string): TargetSchemaTable {
	const path = fileURLToPath(new URL('../../../../../tools/dev/cassandra_target_schema.json', import.meta.url));
	const schema = JSON.parse(readFileSync(path, 'utf8')) as {tables: Array<TargetSchemaTable>};
	const table = schema.tables.find((entry) => entry.name === name);
	if (!table) throw new Error(`${name} is not in the target schema`);
	return table;
}

function slotRow(overrides: Partial<UserNameplateRow> = {}): UserNameplateRow {
	return {
		user_id: OWNER_ID,
		nameplate_id: PERSONAL_ID,
		slot: 0,
		hash: 'a_1f2e3d4c',
		animated: true,
		size_bytes: 98_765,
		created_at: new Date('2026-11-28T12:00:00Z'),
		updated_at: new Date('2026-11-28T12:30:00Z'),
		state: 'active',
		version: 3,
		...overrides,
	};
}

function personalByIdRow(overrides: Partial<NameplateByIdRow> = {}): NameplateByIdRow {
	return {
		nameplate_id: PERSONAL_ID,
		guild_id: PERSONAL_SCOPE,
		owner_id: OWNER_ID,
		slot: 0,
		hash: 'a_1f2e3d4c',
		animated: true,
		available: true,
		...overrides,
	};
}

/**
 * A whole-row upsert of `guilds` as code from before personal banners sends it: its statement names only the
 * columns it knows, and its row object has no `nameplate_flags`.
 */
function oldShapeGuildUpsert(row: Omit<GuildRow, 'nameplate_flags'>): PreparedQuery {
	const columns = GUILD_COLUMNS.filter((column) => column !== 'nameplate_flags');
	const params: CassandraParams = {};
	for (const column of columns) {
		params[column] = (row as Record<string, unknown>)[column] as CassandraParams[string];
	}
	return {
		cql: `INSERT INTO guilds (${columns.join(', ')}) VALUES (${columns.map((column) => `:${column}`).join(', ')});`,
		params,
		kvMeta: {
			action: 'upsert',
			table: {
				name: Guilds.name,
				columns,
				primaryKey: Guilds.primaryKey as ReadonlyArray<string>,
				partitionKey: Guilds.partitionKey as ReadonlyArray<string>,
			},
		},
	};
}

/** The in-memory executor, keeping every statement it is sent. */
class SpyExecutor extends InMemoryCassandraQueryExecutor {
	readonly seen: Array<PreparedQuery> = [];

	override async executeQuery<T = Record<string, unknown>, P extends CassandraParams = CassandraParams>(
		query: PreparedQuery<P>,
	): Promise<Array<T>> {
		this.seen.push(query as PreparedQuery);
		return super.executeQuery<T>(query as PreparedQuery);
	}
}

describe('PersonalNameplateRepository', () => {
	const repository = new PersonalNameplateRepository();
	const owner = createUserID(OWNER_ID);

	test('slot_rows_round_trip_with_every_column', async () => {
		const states: Array<UserNameplateState> = ['active', 'deleting', 'empty'];
		const rows = states.map((state, slot) =>
			slotRow({
				nameplate_id: PERSONAL_ID + BigInt(slot),
				slot,
				state,
				hash: state === 'empty' ? null : `0000000${slot}`,
				animated: slot === 1,
			}),
		);
		for (const row of rows) await repository.upsertSlot(row);
		expect(await repository.listSlots(owner)).toEqual(rows);
		for (const row of rows) expect(await repository.getSlot(owner, row.slot)).toEqual(row);
		expect(await repository.getSlot(owner, 7)).toBeNull();
		expect(await repository.listSlots(createUserID(OWNER_ID + 1n))).toEqual([]);

		const replaced = {...rows[0]!, hash: 'feedbeef', animated: false, size_bytes: 1, version: 4};
		await repository.upsertSlot(replaced);
		expect(await repository.getSlot(owner, 0)).toEqual(replaced);
		const emptied = {...replaced, hash: null, state: 'empty' as const, version: 5};
		await repository.upsertSlot(emptied);
		expect((await repository.getSlot(owner, 0))?.hash).toBeNull();

		await repository.deleteAllSlots(owner);
		expect(await repository.listSlots(owner)).toEqual([]);
	});

	test('list_slots_is_in_slot_order_and_bounded', async () => {
		// Ids run opposite to slots, so clustering order (nameplate_id) is not slot order.
		for (let slot = 0; slot < 12; slot++) {
			await repository.upsertSlot(slotRow({nameplate_id: PERSONAL_ID + BigInt(100 - slot), slot}));
		}
		const listed = await repository.listSlots(owner);
		expect(listed).toHaveLength(PERSONAL_NAMEPLATES_CEILING);
		const slots = listed.map((row) => row.slot);
		expect(slots).toEqual([...slots].sort((left, right) => left - right));
	});

	test('guild_wearers_page_with_a_cursor', async () => {
		const spy = new SpyExecutor();
		setCassandraQueryExecutorForTesting(spy);
		try {
			const guildId = createGuildID(GUILD_ID);
			for (let index = 0; index < 250; index++) {
				// Written out of order: pages follow user_id.
				const userId = createUserID(1420000000000002000n + BigInt((index * 7) % 250));
				await repository.addGuildWearer(guildId, userId, PERSONAL_ID + BigInt(index));
			}
			await repository.addGuildWearer(createGuildID(OTHER_GUILD_ID), owner, PERSONAL_ID);
			spy.seen.length = 0;

			const pages: Array<Array<GuildPersonalWearerRow>> = [];
			let cursor: UserID | undefined;
			for (;;) {
				const page = await repository.listGuildWearers(guildId, cursor);
				if (page.length === 0) break;
				pages.push(page);
				cursor = createUserID(page[page.length - 1]!.user_id);
				if (pages.length > 10) throw new Error('paging does not terminate');
			}
			expect(pages.map((page) => page.length)).toEqual([100, 100, 50]);
			const seen = pages.flat().map((row) => row.user_id);
			expect(new Set(seen).size).toBe(250);
			for (let index = 1; index < seen.length; index++) expect(seen[index]! > seen[index - 1]!).toBe(true);
			for (const row of pages.flat()) expect(row.guild_id).toBe(GUILD_ID);

			const reads = spy.seen.filter((query) => query.kvMeta?.table.name === 'guild_personal_nameplate_wearers');
			expect(reads).toHaveLength(4);
			expect(reads[0]!.params.user_id).toBeUndefined();
			// The second page's read starts after the cursor, not from the first row.
			expect(reads[1]!.params.user_id).toBe(pages[0]![99]!.user_id);
			expect(reads[1]!.kvMeta?.where?.some((clause) => clause.kind === 'gt' && clause.col === 'user_id')).toBe(true);
			for (const read of reads) expect(read.kvMeta?.limit).toBe(100);

			const small = await repository.listGuildWearers(guildId, undefined, 7);
			expect(small.map((row) => row.user_id)).toEqual(seen.slice(0, 7));

			await repository.removeGuildWearer(guildId, createUserID(seen[0]!));
			expect((await repository.listGuildWearers(guildId))[0]?.user_id).toBe(seen[1]);
		} finally {
			setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		}
	});

	test('the_tables_match_the_target_schema', () => {
		const slots = targetSchemaTable('user_nameplates');
		expect(slots.columns.map((column) => column.name)).toEqual([...USER_NAMEPLATE_COLUMNS]);
		expect(slots.primary_key).toBe('((user_id), nameplate_id)');
		expect(UserNameplates.primaryKey).toEqual(['user_id', 'nameplate_id']);
		expect(UserNameplates.partitionKey).toEqual(['user_id']);
		expect(Object.fromEntries(slots.columns.map((column) => [column.name, column.type]))).toEqual({
			user_id: 'bigint',
			nameplate_id: 'bigint',
			slot: 'int',
			hash: 'text',
			animated: 'boolean',
			size_bytes: 'int',
			created_at: 'timestamp',
			updated_at: 'timestamp',
			state: 'text',
			version: 'int',
		});

		const wearers = targetSchemaTable('guild_personal_nameplate_wearers');
		expect(wearers.columns.map((column) => column.name)).toEqual([...GUILD_PERSONAL_WEARER_COLUMNS]);
		expect(wearers.primary_key).toBe('((guild_id), user_id)');
		expect(GuildPersonalNameplateWearers.primaryKey).toEqual(['guild_id', 'user_id']);
		expect(GuildPersonalNameplateWearers.partitionKey).toEqual(['guild_id']);
		expect(wearers.columns.every((column) => column.type === 'bigint')).toBe(true);

		const byId = targetSchemaTable('guild_nameplates_by_id');
		expect(byId.columns.map((column) => column.name)).toEqual([...GuildNameplatesById.columns]);
		expect(byId.columns.find((column) => column.name === 'owner_id')?.type).toBe('bigint');
		expect(byId.columns.find((column) => column.name === 'slot')?.type).toBe('int');
		// Older tables list their columns in another order than the DSL: compare as sets.
		const names = (table: string) => new Set(targetSchemaTable(table).columns.map((column) => column.name));
		expect(names('guild_members')).toEqual(new Set(GUILD_MEMBER_COLUMNS));
		expect(names('guilds')).toEqual(new Set(GUILD_COLUMNS));
		const typeOf = (table: string, name: string) =>
			targetSchemaTable(table).columns.find((column) => column.name === name)?.type;
		expect(typeOf('guild_members', 'personal_nameplate_id')).toBe('bigint');
		expect(typeOf('guild_members', 'flag_banner')).toBe('text');
		expect(typeOf('guilds', 'nameplate_flags')).toBe('int');
	});
});

describe('personal by-id rows', () => {
	const repository = new NameplateRepository();

	test('by_id_owner_id_round_trips', async () => {
		// The slot rides on the by-id row, so resolve can apply the owner's limit from the cached row alone.
		const row = personalByIdRow({slot: 2});
		await repository.createPersonalById(row);
		expect(await repository.getById(PERSONAL_ID)).toEqual(row);
		// Personal banners have no row in a guild's list (spec section 5.1).
		expect(await repository.listByGuild(PERSONAL_SCOPE)).toEqual([]);

		expect(await repository.setPersonalById(PERSONAL_ID, {hash: '0badf00d', animated: false, available: false})).toBe(
			true,
		);
		expect(await repository.getById(PERSONAL_ID)).toEqual({
			...row,
			hash: '0badf00d',
			animated: false,
			available: false,
		});
		expect(await repository.getManyById([PERSONAL_ID, PERSONAL_ID + 1n])).toEqual([
			{...row, hash: '0badf00d', animated: false, available: false},
		]);
	});

	test('set_personal_by_id_writes_no_row_from_nothing_and_never_a_community_row', async () => {
		expect(await repository.setPersonalById(PERSONAL_ID, {hash: '0badf00d', animated: false, available: true})).toBe(
			false,
		);
		expect(await repository.getById(PERSONAL_ID)).toBeNull();

		await repository.create(nameplateRow());
		expect(await repository.setPersonalById(NAMEPLATE_ID, {hash: '0badf00d', animated: false, available: true})).toBe(
			false,
		);
		expect((await repository.getById(NAMEPLATE_ID))?.hash).toBe('a_1f2e3d4c');
	});

	test('create_personal_by_id_refuses_a_row_outside_the_personal_scope', async () => {
		await expect(repository.createPersonalById(personalByIdRow({guild_id: GUILD_ID}))).rejects.toThrow();
		await expect(repository.createPersonalById(personalByIdRow({owner_id: null}))).rejects.toThrow();
		await expect(repository.createPersonalById(personalByIdRow({slot: null}))).rejects.toThrow();
		await expect(repository.createPersonalById(personalByIdRow({slot: undefined}))).rejects.toThrow();
		expect(await repository.getById(PERSONAL_ID)).toBeNull();
	});

	test('community_by_id_rows_have_no_owner', async () => {
		await repository.create(nameplateRow());
		await repository.create(nameplateRow({guild_id: INSTANCE_SCOPE, nameplate_id: NAMEPLATE_ID + 9n}));
		expect((await repository.getById(NAMEPLATE_ID))?.owner_id ?? null).toBeNull();
		expect((await repository.getById(NAMEPLATE_ID + 9n))?.owner_id ?? null).toBeNull();
		expect((await repository.getById(NAMEPLATE_ID))?.slot ?? null).toBeNull();
		expect((await repository.getById(NAMEPLATE_ID + 9n))?.slot ?? null).toBeNull();
	});
});

describe('PersonalNameplateCache', () => {
	const repository = new NameplateRepository();
	let now = 1_000_000;

	beforeEach(() => {
		now = 1_000_000;
		clearPersonalNameplateCacheForTesting();
		setPersonalNameplateCacheClockForTesting(() => now);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		setPersonalNameplateCacheClockForTesting(null);
		clearPersonalNameplateCacheForTesting();
	});

	function countReads() {
		return vi.spyOn(NameplateRepository.prototype, 'getManyById');
	}

	test('cache_expires_after_10s_and_forget_drops_at_once', async () => {
		await repository.createPersonalById(personalByIdRow());
		const reads = countReads();
		expect(await getPersonalById(PERSONAL_ID)).toEqual(personalByIdRow());
		expect(reads).toHaveBeenCalledTimes(1);

		await repository.setPersonalById(PERSONAL_ID, {hash: '0badf00d', animated: false, available: true});
		now += PERSONAL_NAMEPLATE_CACHE_TTL_MS - 1;
		expect((await getPersonalById(PERSONAL_ID))?.hash).toBe('a_1f2e3d4c');
		expect(reads).toHaveBeenCalledTimes(1);

		now += 1;
		expect((await getPersonalById(PERSONAL_ID))?.hash).toBe('0badf00d');
		expect(reads).toHaveBeenCalledTimes(2);

		await repository.setPersonalById(PERSONAL_ID, {hash: 'a_12345678', animated: true, available: true});
		forgetPersonalById(PERSONAL_ID);
		expect((await getPersonalById(PERSONAL_ID))?.hash).toBe('a_12345678');
		expect(reads).toHaveBeenCalledTimes(3);
	});

	test('cache_batches_reads_of_one_turn', async () => {
		const ids = [PERSONAL_ID, PERSONAL_ID + 1n, PERSONAL_ID + 2n];
		const reads = countReads();
		const spy = new SpyExecutor();
		setCassandraQueryExecutorForTesting(spy);
		try {
			for (const id of ids) await repository.createPersonalById(personalByIdRow({nameplate_id: id}));
			spy.seen.length = 0;
			const lookups = Array.from({length: 300}, (_, index) => getPersonalById(ids[index % 3]!));
			const rows = await Promise.all(lookups);
			rows.forEach((row, index) => expect(row?.nameplate_id).toBe(ids[index % 3]));
			// One batched read of the turn, naming each of the 3 ids once.
			expect(reads).toHaveBeenCalledTimes(1);
			expect([...reads.mock.calls[0]![0]].sort()).toEqual(ids);
			const byIdReads = spy.seen.filter((query) => query.kvMeta?.table.name === 'guild_nameplates_by_id');
			expect(byIdReads).toHaveLength(1);
			expect(byIdReads[0]!.kvMeta?.action).toBe('select');
		} finally {
			setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		}
	});

	test('cache_answers_only_personal_rows_and_remembers_misses', async () => {
		await repository.create(nameplateRow());
		const reads = countReads();
		expect(await getPersonalById(NAMEPLATE_ID)).toBeNull();
		expect(await getPersonalById(PERSONAL_ID + 50n)).toBeNull();
		expect(reads).toHaveBeenCalledTimes(2);
		expect(await getPersonalById(NAMEPLATE_ID)).toBeNull();
		expect(await getPersonalById(PERSONAL_ID + 50n)).toBeNull();
		expect(reads).toHaveBeenCalledTimes(2);
	});

	test('a_failed_read_is_not_cached', async () => {
		await repository.createPersonalById(personalByIdRow());
		const reads = countReads().mockRejectedValueOnce(new Error('database down'));
		await expect(getPersonalById(PERSONAL_ID)).rejects.toThrow('database down');
		expect(await getPersonalById(PERSONAL_ID)).toEqual(personalByIdRow());
		expect(reads).toHaveBeenCalledTimes(2);
	});

	test('cache_holds_at_most_4096', async () => {
		const reads = countReads();
		for (let index = 0; index <= PERSONAL_NAMEPLATE_CACHE_MAX; index++) {
			primePersonalById(personalByIdRow({nameplate_id: PERSONAL_ID + BigInt(index)}));
		}
		expect(personalNameplateCacheSizeForTesting()).toBe(PERSONAL_NAMEPLATE_CACHE_MAX);
		const newest = PERSONAL_ID + BigInt(PERSONAL_NAMEPLATE_CACHE_MAX);
		expect((await getPersonalById(newest))?.nameplate_id).toBe(newest);
		expect(reads).not.toHaveBeenCalled();
		// The oldest entry was evicted: looking it up reads it (there is no row).
		expect(await getPersonalById(PERSONAL_ID)).toBeNull();
		expect(reads).toHaveBeenCalledTimes(1);
		expect(personalNameplateCacheSizeForTesting()).toBe(PERSONAL_NAMEPLATE_CACHE_MAX);
	});

	test('cached_rows_are_copies_the_caller_cannot_change', async () => {
		const primed = personalByIdRow();
		primePersonalById(primed);
		primed.hash = '0badf00d';
		expect((await getPersonalById(PERSONAL_ID))?.hash).toBe('a_1f2e3d4c');

		const served = await getPersonalById(PERSONAL_ID);
		expect(() => {
			(served as NameplateByIdRow).hash = '0badf00d';
		}).toThrow(TypeError);
		expect((await getPersonalById(PERSONAL_ID))?.hash).toBe('a_1f2e3d4c');

		// A row read from the database is stored the same way.
		await repository.createPersonalById(personalByIdRow({nameplate_id: PERSONAL_ID + 1n}));
		const read = await getPersonalById(PERSONAL_ID + 1n);
		expect(Object.isFrozen(read)).toBe(true);
	});

	test('clear_drops_a_batch_still_being_collected', async () => {
		const reads = countReads();
		const pending = getPersonalById(PERSONAL_ID);
		clearPersonalNameplateCacheForTesting();
		expect(await pending).toBeNull();
		expect(reads).toHaveBeenCalledTimes(1);
		// The batch read answered its caller but was not cached after the reset.
		expect(personalNameplateCacheSizeForTesting()).toBe(0);
	});

	test('prime_replaces_a_cached_row', async () => {
		await repository.createPersonalById(personalByIdRow());
		const reads = countReads();
		expect((await getPersonalById(PERSONAL_ID))?.hash).toBe('a_1f2e3d4c');
		primePersonalById(personalByIdRow({hash: '0badf00d', animated: false}));
		expect(await getPersonalById(PERSONAL_ID)).toEqual(personalByIdRow({hash: '0badf00d', animated: false}));
		expect(reads).toHaveBeenCalledTimes(1);
	});

	test('a_read_in_flight_does_not_overwrite_a_prime_or_a_forget', async () => {
		const stale = personalByIdRow({hash: 'a_1f2e3d4c'});
		let release: (rows: Array<NameplateByIdRow>) => void = () => {};
		const reads = countReads().mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		const inFlight = getPersonalById(PERSONAL_ID);
		const other = getPersonalById(PERSONAL_ID + 1n);
		await new Promise((resolve) => setImmediate(resolve));
		expect(reads).toHaveBeenCalledTimes(1);
		primePersonalById(personalByIdRow({hash: '0badf00d'}));
		forgetPersonalById(PERSONAL_ID + 1n);
		await repository.createPersonalById(personalByIdRow({nameplate_id: PERSONAL_ID + 1n}));
		release([stale]);
		expect(await inFlight).toEqual(stale);
		expect(await other).toBeNull();

		// The read that started before the prime and the forget is not cached over them.
		expect((await getPersonalById(PERSONAL_ID))?.hash).toBe('0badf00d');
		expect(reads).toHaveBeenCalledTimes(1);
		expect((await getPersonalById(PERSONAL_ID + 1n))?.nameplate_id).toBe(PERSONAL_ID + 1n);
		expect(reads).toHaveBeenCalledTimes(2);
	});
});

describe('CosmeticFontRepository', () => {
	const repository = new CosmeticFontRepository();

	test('font rows round trip in the instance scope', async () => {
		const row = fontRow();
		await repository.create(row);
		await repository.create(fontRow({font_id: FONT_ID + 1n, family: 'Cosmetics Serif', format: 'otf'}));
		expect(await repository.get(FONT_ID)).toEqual(row);
		expect((await repository.list()).map((font) => font.font_id)).toEqual([FONT_ID, FONT_ID + 1n]);
		expect(await repository.get(FONT_ID + 5n)).toBeNull();
	});

	test('update changes metadata only, delete removes the row', async () => {
		await repository.create(fontRow());
		const updated = await repository.update(FONT_ID, {display_name: 'Cosmetic Sans', available: false});
		expect(updated?.display_name).toBe('Cosmetic Sans');
		expect(updated?.available).toBe(false);
		expect(updated?.hash).toBe('9a8b7c6d');
		expect(updated?.version).toBe(2);
		expect(await repository.get(FONT_ID)).toEqual(updated);
		expect(await repository.update(FONT_ID + 1n, {display_name: 'Ghost'})).toBeNull();
		expect(await repository.list()).toHaveLength(1);
		await repository.delete(FONT_ID);
		expect(await repository.list()).toEqual([]);
	});

	test('font wearers page by 100', async () => {
		const keys = wearerKeys(250);
		for (const key of keys) {
			await repository.addWearer(FONT_ID, key.guild_id, key.user_id);
		}
		await repository.removeWearer(FONT_ID, keys[0]!.guild_id, keys[0]!.user_id);
		const pages = await pageAll((after) => repository.listWearers(FONT_ID, after));
		expect(pages.map((page) => page.length)).toEqual([100, 100, 49]);
		const seen = pages.flat().map(keyString);
		expect(new Set(seen)).toEqual(new Set(keys.slice(1).map(keyString)));
		for (const row of pages.flat()) expect(row.font_id).toBe(FONT_ID);
	});
});

describe('member and guild cosmetics columns', () => {
	let harness: ApiTestHarness;
	beforeEach(async () => {
		harness = await createApiTestHarness();
	});
	afterEach(async () => {
		await harness?.shutdown();
	});

	async function readCosmetics(guildId: GuildID, userId: UserID) {
		const member = await new GuildRepository().getMember(guildId, userId);
		expect(member).not.toBeNull();
		return {
			nameplateId: member!.nameplateId,
			personalNameplateId: member!.personalNameplateId,
			nameplateHash: member!.nameplateHash,
			nameplateSourceGuildId: member!.nameplateSourceGuildId,
			nameFontId: member!.nameFontId,
			nameFontHash: member!.nameFontHash,
		};
	}

	test('a new member has no cosmetics', async () => {
		const {guild, members} = await setupTestGuildWithMembers(harness, 1);
		expect(await readCosmetics(createGuildID(BigInt(guild.id)), createUserID(BigInt(members[0]!.userId)))).toEqual({
			nameplateId: null,
			personalNameplateId: null,
			nameplateHash: null,
			nameplateSourceGuildId: null,
			nameFontId: null,
			nameFontHash: null,
		});
	});

	test('nick_and_role_changes_keep_cosmetics', async () => {
		const {owner, guild, members} = await setupTestGuildWithMembers(harness, 1);
		const guildId = createGuildID(BigInt(guild.id));
		const target = members[0]!;
		const userId = createUserID(BigInt(target.userId));
		const repository = new GuildRepository();
		const before = await repository.getMember(guildId, userId);
		await repository.upsertMember(
			{
				...before!.toRow(),
				nameplate_id: NAMEPLATE_ID,
				personal_nameplate_id: PERSONAL_ID,
				nameplate_hash: 'a_1f2e3d4c',
				nameplate_source_guild_id: OTHER_GUILD_ID,
				name_font_id: FONT_ID,
				name_font_hash: '9a8b7c6d',
			},
			before!.toRow(),
		);
		const worn = {
			nameplateId: NAMEPLATE_ID,
			personalNameplateId: PERSONAL_ID,
			nameplateHash: 'a_1f2e3d4c',
			nameplateSourceGuildId: OTHER_GUILD_ID,
			nameFontId: FONT_ID,
			nameFontHash: '9a8b7c6d',
		};
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		await updateMember(harness, owner.token, guild.id, target.userId, {nick: 'Renamed'});
		expect((await repository.getMember(guildId, userId))?.nickname).toBe('Renamed');
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		const role = await createRole(harness, owner.token, guild.id, {name: 'Dressed'});
		await addMemberRole(harness, owner.token, guild.id, target.userId, role.id);
		expect((await repository.getMember(guildId, userId))?.roleIds.has(BigInt(role.id) as never)).toBe(true);
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		const otherRole = await createRole(harness, owner.token, guild.id, {name: 'Restyled'});
		await updateMember(harness, owner.token, guild.id, target.userId, {roles: [otherRole.id]});
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guild.id}/members/${target.userId}`)
			.body({communication_disabled_until: new Date(Date.now() + 60 * 60 * 1000).toISOString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect((await repository.getMember(guildId, userId))?.communicationDisabledUntil).not.toBeNull();
		expect(await readCosmetics(guildId, userId)).toEqual(worn);
	});

	test('blocklist_set_round_trips', async () => {
		const {guild} = await setupTestGuildWithMembers(harness, 0);
		const guildId = createGuildID(BigInt(guild.id));
		const repository = new GuildRepository();
		const initial = await repository.findUnique(guildId);
		expect(initial?.nameplateBlocklist).toEqual(new Set());

		const blocked = new Set([NAMEPLATE_ID, NAMEPLATE_ID + 1n]);
		const updated = await repository.upsertPartial(guildId, {nameplate_blocklist: blocked}, initial!.toRow());
		expect(updated.nameplateBlocklist).toEqual(blocked);
		const reread = await repository.findUnique(guildId);
		expect(reread?.nameplateBlocklist).toEqual(blocked);
		expect(reread?.toRow().nameplate_blocklist).toEqual(blocked);

		const renamed = await repository.upsertPartial(guildId, {name: 'Still blocking'}, reread!.toRow());
		expect(renamed.nameplateBlocklist).toEqual(blocked);

		const cleared = await repository.upsertPartial(guildId, {nameplate_blocklist: null}, renamed.toRow());
		expect(cleared.nameplateBlocklist).toEqual(new Set());
	});
	test('guild_nameplate_flags_absent_reads_as_0', async () => {
		const {guild} = await setupTestGuildWithMembers(harness, 0);
		const guildId = createGuildID(BigInt(guild.id));
		const repository = new GuildRepository();
		const initial = await repository.findUnique(guildId);
		expect(initial?.nameplateFlags).toBe(0);
		expect(initial?.toRow().nameplate_flags).toBeNull();

		// Unknown bits are kept as stored.
		const flagged = await repository.upsertPartial(guildId, {nameplate_flags: 19}, initial!.toRow());
		expect(flagged.nameplateFlags).toBe(19);
		const reread = await repository.findUnique(guildId);
		expect(reread?.nameplateFlags).toBe(19);
		expect(reread?.toRow().nameplate_flags).toBe(19);
		const renamed = await repository.upsertPartial(guildId, {name: 'Still flagged'}, reread!.toRow());
		expect(renamed.nameplateFlags).toBe(19);

		const cleared = await repository.upsertPartial(guildId, {nameplate_flags: 0}, renamed.toRow());
		expect(cleared.nameplateFlags).toBe(0);

		const {nameplate_flags: _absent, ...oldRow} = cleared.toRow();
		expect(new Guild(oldRow as GuildRow).nameplateFlags).toBe(0);
		expect(new Guild({...oldRow, nameplate_flags: null} as GuildRow).nameplateFlags).toBe(0);

		// A guild row written by old code: its statement does not name the column, so the stored row has no key.
		const oldGuildId = createGuildID(BigInt(guild.id) + 1_000_000n);
		const spy = new SpyExecutor();
		setCassandraQueryExecutorForTesting(spy);
		try {
			await upsertOne(oldShapeGuildUpsert({...oldRow, guild_id: oldGuildId}));
			// The in-memory executor stores what the statement names, so the stored row has no key at all.
			const written = spy.seen.find((query) => query.kvMeta?.table.name === 'guilds');
			expect(written?.kvMeta?.table.columns).not.toContain('nameplate_flags');
			expect(written?.params).not.toHaveProperty('nameplate_flags');
			expect((await repository.findUnique(oldGuildId))?.nameplateFlags).toBe(0);
		} finally {
			setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
		}
	});
});
