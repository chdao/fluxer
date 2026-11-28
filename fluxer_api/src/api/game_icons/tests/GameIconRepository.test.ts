// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {GAME_ICON_COLUMNS, type GameIconRow} from '@app/api/database/types/GameIconTypes';
import {GameIconLru} from '@app/api/game_icons/GameIconLru';
import {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import {GameIcons} from '@app/api/Tables';
import {GAME_ICON_LRU_MAX, GAME_ICON_LRU_TTL_MS} from '@fluxer/constants/src/GameIconConstants';
import {describe, expect, test} from 'vitest';

const HADES = 1145360n;

function iconRow(overrides: Partial<GameIconRow> = {}): GameIconRow {
	return {
		source: 'steam',
		app_id: HADES,
		state: 'ok',
		hash: '3f9c0a7d12e4b8a6',
		steam_icon: '0123456789abcdef0123456789abcdef01234567',
		checked_at: new Date('2026-11-28T12:00:00Z'),
		next_check_at: new Date('2026-12-28T12:00:00Z'),
		failures: 0,
		retired_hash: null,
		retired_at: null,
		cover_hash: null,
		steam_cover: null,
		retired_cover_hash: null,
		retired_cover_at: null,
		...overrides,
	};
}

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

describe('GameIconRepository', () => {
	const repository = new GameIconRepository();

	test('rows_round_trip_with_every_column', async () => {
		const ok = iconRow({
			retired_hash: '0000aaaa1111bbbb',
			retired_at: new Date('2026-11-27T08:00:00Z'),
		});
		await repository.upsert(ok);
		expect(await repository.get('steam', HADES)).toEqual(ok);

		const none = iconRow({
			app_id: 4_294_967_295n,
			state: 'none',
			hash: null,
			steam_icon: null,
			checked_at: null,
			next_check_at: null,
			failures: 3,
		});
		await repository.upsert(none);
		expect(await repository.get('steam', 4_294_967_295n)).toEqual(none);
		expect(await repository.get('steam', 1n)).toBeNull();
	});

	test('upsert_replaces_the_whole_row', async () => {
		await repository.upsert(iconRow({retired_hash: '0000aaaa1111bbbb', retired_at: new Date('2026-11-27T08:00:00Z')}));
		const blocked = iconRow({state: 'blocked', hash: null, retired_hash: null, retired_at: null, failures: 0});
		await repository.upsert(blocked);
		expect(await repository.get('steam', HADES)).toEqual(blocked);
	});

	test('list_returns_the_whole_steam_partition_in_app_id_order', async () => {
		const ids = [1145360n, 70n, 4_294_967_295n, 1n, 620n];
		for (const id of ids) await repository.upsert(iconRow({app_id: id}));
		const listed = await repository.list('steam');
		expect(listed.map((row) => row.app_id)).toEqual([1n, 70n, 620n, 1145360n, 4_294_967_295n]);
		for (const row of listed) expect(row).toEqual(iconRow({app_id: row.app_id}));
	});

	test('the_table_has_no_user_column', () => {
		const columns: ReadonlyArray<string> = GAME_ICON_COLUMNS;
		const schema = targetSchemaTable('game_icons');
		const schemaColumns = schema.columns.map((column) => column.name);
		for (const list of [columns, schemaColumns]) {
			for (const column of list) expect(column).not.toMatch(/user/);
		}
		// The DSL and the Cassandra target schema describe the same table (spec section 6.1).
		expect(schemaColumns).toEqual([...columns]);
		expect(schema.primary_key).toBe('((source), app_id)');
		expect(GameIcons.primaryKey).toEqual(['source', 'app_id']);
		expect(GameIcons.partitionKey).toEqual(['source']);
		expect(Object.fromEntries(schema.columns.map((column) => [column.name, column.type]))).toEqual({
			source: 'text',
			app_id: 'bigint',
			state: 'text',
			hash: 'text',
			steam_icon: 'text',
			checked_at: 'timestamp',
			next_check_at: 'timestamp',
			failures: 'int',
			retired_hash: 'text',
			retired_at: 'timestamp',
			cover_hash: 'text',
			steam_cover: 'text',
			retired_cover_hash: 'text',
			retired_cover_at: 'timestamp',
		});
	});

	test('cover_columns_round_trip', async () => {
		const ok = iconRow({
			cover_hash: '5e1fa0c2b3d4e5f6',
			steam_cover: `${'0a'.repeat(20)}/library_600x900.jpg`,
			retired_cover_hash: '0000cccc1111dddd',
			retired_cover_at: new Date('2026-11-27T08:00:00Z'),
		});
		await repository.upsert(ok);
		expect(await repository.get('steam', HADES)).toEqual(ok);
	});

	test('a_row_stored_before_covers_reads_its_cover_columns_as_null', async () => {
		// The columns an API without covers writes: none of the four cover columns.
		const {cover_hash, steam_cover, retired_cover_hash, retired_cover_at, ...old} = iconRow();
		void [cover_hash, steam_cover, retired_cover_hash, retired_cover_at];
		await repository.upsert(old as GameIconRow);
		const expected = iconRow();
		expect(await repository.get('steam', HADES)).toEqual(expected);
		expect(await repository.list('steam')).toEqual([expected]);
		expect(await repository.listPage('steam', null, 10)).toEqual([expected]);
	});
});

describe('GameIconLru', () => {
	function lruWithClock(): {lru: GameIconLru; advance: (ms: number) => void} {
		let now = 1_000_000;
		return {lru: new GameIconLru(() => now), advance: (ms) => (now += ms)};
	}

	test('lru_expires_after_10_minutes', () => {
		const {lru, advance} = lruWithClock();
		const row = iconRow();
		lru.set('steam', HADES, row);
		advance(GAME_ICON_LRU_TTL_MS - 1);
		expect(lru.get('steam', HADES)).toEqual(row);
		advance(1);
		expect(lru.get('steam', HADES)).toBeUndefined();
	});

	test('lru_evicts_oldest_past_10000', () => {
		const {lru} = lruWithClock();
		for (let id = 1; id <= GAME_ICON_LRU_MAX; id++) lru.set('steam', BigInt(id), null);
		// Reading app 1 makes it the most recent, so app 2 is now the oldest.
		expect(lru.get('steam', 1n)).toBeNull();
		lru.set('steam', BigInt(GAME_ICON_LRU_MAX + 1), iconRow({app_id: BigInt(GAME_ICON_LRU_MAX + 1)}));
		expect(lru.size).toBe(GAME_ICON_LRU_MAX);
		expect(lru.get('steam', 2n)).toBeUndefined();
		expect(lru.get('steam', 1n)).toBeNull();
		expect(lru.get('steam', 3n)).toBeNull();
		expect(lru.get('steam', BigInt(GAME_ICON_LRU_MAX + 1))?.app_id).toBe(BigInt(GAME_ICON_LRU_MAX + 1));
	});

	test('lru_caches_absence_as_null', () => {
		const {lru} = lruWithClock();
		expect(lru.get('steam', HADES)).toBeUndefined();
		lru.set('steam', HADES, null);
		expect(lru.get('steam', HADES)).toBeNull();
	});

	test('lru_set_again_restarts_the_ttl_and_forget_and_clear_drop_entries', () => {
		const {lru, advance} = lruWithClock();
		lru.set('steam', HADES, null);
		advance(GAME_ICON_LRU_TTL_MS - 1);
		const row = iconRow();
		lru.set('steam', HADES, row);
		advance(GAME_ICON_LRU_TTL_MS - 1);
		expect(lru.get('steam', HADES)).toEqual(row);

		lru.set('steam', 70n, null);
		lru.forget('steam', HADES);
		expect(lru.get('steam', HADES)).toBeUndefined();
		expect(lru.get('steam', 70n)).toBeNull();
		lru.clear();
		expect(lru.get('steam', 70n)).toBeUndefined();
		expect(lru.size).toBe(0);
	});
});
