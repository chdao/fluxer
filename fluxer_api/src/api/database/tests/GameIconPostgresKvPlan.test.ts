// SPDX-License-Identifier: AGPL-3.0-or-later

import {getKvMeta} from '@app/api/database/CassandraMetaRegistry';
import {
	type CassandraQueryExecutorForTesting,
	setCassandraQueryExecutorForTesting,
} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, KvQueryMeta, PreparedQuery} from '@app/api/database/CassandraTypes';
import {buildCandidatePlan, keyFromColumns} from '@app/api/database/PostgresKvQueryExecutor';
import {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {afterEach, beforeEach, describe, expect, test} from 'vitest';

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

	reset(): void {
		this.inner.reset();
		this.recorded.length = 0;
	}
}

function expectWriteBindsTheKey(recorded: Recorded): void {
	const {meta, params} = recorded;
	const label = `${meta.action} ${meta.table.name}`;
	const pk = (meta.pkColumns ?? meta.table.primaryKey) as ReadonlyArray<string>;
	for (const column of pk) {
		expect(params[column], `${label} binds ${column}`).not.toBeUndefined();
		expect(params[column], `${label} binds ${column}`).not.toBeNull();
	}
	expect(() => keyFromColumns(pk, params as Record<string, unknown>), label).not.toThrow();
}

function planKind(recorded: Recorded): string {
	let plan: ReturnType<typeof buildCandidatePlan> | undefined;
	expect(() => {
		plan = buildCandidatePlan(recorded.meta, recorded.params);
	}, `${recorded.meta.action} ${recorded.meta.table.name}`).not.toThrow();
	return plan!.candidates.kind;
}

describe('game icons on the Postgres key-value backend', () => {
	let recorder: RecordingExecutor;
	beforeEach(() => {
		recorder = new RecordingExecutor();
		setCassandraQueryExecutorForTesting(recorder);
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
	});

	test('game_icon_queries_are_planned_by_postgres_kv', async () => {
		const repository = new GameIconRepository();
		await repository.upsert({
			source: 'steam',
			app_id: 1145360n,
			state: 'ok',
			hash: '3f9c0a7d12e4b8a6',
			steam_icon: '0123456789abcdef0123456789abcdef01234567',
			checked_at: new Date(),
			next_check_at: new Date(),
			failures: 0,
			retired_hash: null,
			retired_at: null,
			cover_hash: '5e1fa0c2b3d4e5f6',
			steam_cover: 'library_600x900.jpg',
			retired_cover_hash: null,
			retired_cover_at: null,
		});
		const writes = recorder.recorded.splice(0);
		expect(writes.map((entry) => entry.meta.action)).toEqual(['upsert']);
		for (const entry of writes) {
			expect(entry.meta.table.name).toBe('game_icons');
			expectWriteBindsTheKey(entry);
		}

		expect(await repository.get('steam', 1145360n)).not.toBeNull();
		const keyReads = recorder.recorded.splice(0);
		expect(keyReads).toHaveLength(1);
		expect(keyReads[0]!.meta.table.name).toBe('game_icons');
		expect(keyReads[0]!.meta.action).toBe('select');
		expect(planKind(keyReads[0]!)).toBe('rowKeys');

		expect(await repository.list('steam')).toHaveLength(1);
		const partitionReads = recorder.recorded.splice(0);
		expect(partitionReads).toHaveLength(1);
		expect(partitionReads[0]!.meta.table.name).toBe('game_icons');
		expect(partitionReads[0]!.meta.action).toBe('select');
		expect(planKind(partitionReads[0]!)).toBe('range');

		await repository.delete('steam', 1145360n);
		const deletes = recorder.recorded.splice(0);
		expect(deletes.map((entry) => entry.meta.action)).toEqual(['delete']);
		for (const entry of deletes) {
			expect(entry.meta.table.name).toBe('game_icons');
			expectWriteBindsTheKey(entry);
			expect(planKind(entry)).toBe('rowKeys');
		}
		expect(await repository.get('steam', 1145360n)).toBeNull();
	});
});
