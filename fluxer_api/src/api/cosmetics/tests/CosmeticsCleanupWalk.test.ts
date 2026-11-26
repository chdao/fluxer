// SPDX-License-Identifier: AGPL-3.0-or-later

import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {
	CLEAR_BATCH_SIZE,
	CosmeticsCleanup,
	type MemberCosmeticsClearer,
	type WornMatch,
} from '@app/api/cosmetics/CosmeticsCleanup';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {getKvMeta} from '@app/api/database/CassandraMetaRegistry';
import {
	type CassandraQueryExecutorForTesting,
	setCassandraQueryExecutorForTesting,
} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, KvQueryMeta, PreparedQuery} from '@app/api/database/CassandraTypes';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {afterEach, beforeEach, describe, expect, test} from 'vitest';

/** Counts the reads of each table, delegating to the in-memory executor. */
class CountingExecutor implements CassandraQueryExecutorForTesting {
	readonly inner = new InMemoryCassandraQueryExecutor();
	readonly reads = new Map<string, number>();

	async executeQuery<T = Record<string, unknown>, P extends CassandraParams = CassandraParams>(
		query: PreparedQuery<P>,
	): Promise<Array<T>> {
		const meta: KvQueryMeta | undefined = query.kvMeta ?? getKvMeta(query.cql);
		if (meta && (meta.action === 'select' || meta.action === 'count')) {
			this.reads.set(meta.table.name, (this.reads.get(meta.table.name) ?? 0) + 1);
		}
		return this.inner.executeQuery<T>(query);
	}

	async executeBatch(
		queries: Array<{query: string; params: object; meta?: KvQueryMeta}>,
		atomic?: boolean,
	): Promise<void> {
		await this.inner.executeBatch(queries, atomic);
	}

	reset(): void {
		this.inner.reset();
		this.reads.clear();
	}
}

const NAMEPLATE_ID = 1420000000000000501n;
const FONT_ID = 1420000000000000701n;
const GUILDS = 30;
const PER_GUILD = 100;
const FIRST_GUILD = 1440000000000000000n;
const FIRST_USER = 1450000000000000000n;

/**
 * On the Postgres key-value backend a wearer page reads the whole wearer partition, so a job must walk the
 * wearers once with a cursor, never restart from the first page after each removal (review of Task 5).
 */
describe('Clearing jobs walk the wearer partition once', () => {
	let executor: CountingExecutor;
	const nameplates = new NameplateRepository();
	const fonts = new CosmeticFontRepository();

	beforeEach(() => {
		executor = new CountingExecutor();
		setCassandraQueryExecutorForTesting(executor);
	});

	afterEach(() => {
		setCassandraQueryExecutorForTesting(null);
	});

	/** Takes each wearer off by removing its index row, as the real member write does. */
	function members(cleared: Array<string>): MemberCosmeticsClearer {
		return {
			async clearWornCosmetics(guildId, userId, match: WornMatch) {
				cleared.push(`${guildId}:${userId}`);
				if ('nameplateId' in match) await nameplates.removeWearer(match.nameplateId, guildId, userId);
				if ('fontId' in match) await fonts.removeWearer(match.fontId, guildId, userId);
				return 'cleared';
			},
			async finishNameplateDeletion() {},
		};
	}

	function cleanup(cleared: Array<string>): CosmeticsCleanup {
		return new CosmeticsCleanup({
			nameplates,
			fonts,
			guildRepository: {
				getMember: async () => null,
				findUnique: async () => null,
			},
			userGuildIds: async () => [],
			members: members(cleared),
			prefetchUsers: async () => {},
			finishFontDeletion: async () => {},
		});
	}

	async function seed(add: (guildId: bigint, userId: bigint) => Promise<void>): Promise<number> {
		let total = 0;
		for (let guild = 0; guild < GUILDS; guild++) {
			for (let user = 0; user < PER_GUILD; user++) {
				await add(FIRST_GUILD + BigInt(guild), FIRST_USER + BigInt(guild * PER_GUILD + user));
				total++;
			}
		}
		return total;
	}

	test('deleting_a_banner_with_3000_wearers_reads_the_partition_once_per_page', async () => {
		await nameplates.create({
			guild_id: 0n,
			nameplate_id: NAMEPLATE_ID,
			name: 'Aurora',
			hash: 'a_1f2e3d4c',
			animated: true,
			size_bytes: 1,
			creator_id: 1n,
			created_at: new Date(),
			available: false,
			version: 1,
		});
		const total = await seed((guildId, userId) => nameplates.addWearer(NAMEPLATE_ID, guildId, userId));
		executor.reads.clear();
		const cleared: Array<string> = [];

		const result = await cleanup(cleared).run({kind: 'nameplate_deleted', nameplateId: NAMEPLATE_ID});

		const pages = Math.ceil(total / CLEAR_BATCH_SIZE);
		expect(result.cleared).toBe(total);
		expect(new Set(cleared).size).toBe(total);
		expect(result.batches).toBe(pages);
		// Each page is at most two key-prefix reads (the rest of one guild, then later guilds), plus the
		// empty page that ends the walk. Restarting after every removal would be thousands.
		const wearerReads = executor.reads.get('nameplate_wearers') ?? 0;
		expect(wearerReads).toBeGreaterThanOrEqual(pages);
		expect(wearerReads).toBeLessThanOrEqual(2 * pages + 2);
		expect(await nameplates.countWearers(NAMEPLATE_ID)).toBe(0);
	});

	test('deleting_a_font_with_3000_wearers_reads_the_partition_once_per_page', async () => {
		const total = await seed((guildId, userId) => fonts.addWearer(FONT_ID, guildId, userId));
		executor.reads.clear();
		const cleared: Array<string> = [];

		const result = await cleanup(cleared).run({kind: 'font_deleted', fontId: FONT_ID});

		const pages = Math.ceil(total / CLEAR_BATCH_SIZE);
		expect(result.cleared).toBe(total);
		expect(result.batches).toBe(pages);
		const wearerReads = executor.reads.get('font_wearers') ?? 0;
		expect(wearerReads).toBeLessThanOrEqual(2 * pages + 2);
		expect(await fonts.listWearers(FONT_ID)).toEqual([]);
	});

	test('blocking_walks_only_that_guilds_wearers', async () => {
		await seed((guildId, userId) => nameplates.addWearer(NAMEPLATE_ID, guildId, userId));
		executor.reads.clear();
		const cleared: Array<string> = [];
		const blockedIn = FIRST_GUILD + 7n;
		const job = new CosmeticsCleanup({
			nameplates,
			fonts,
			guildRepository: {
				getMember: async () => null,
				findUnique: async () => ({nameplateBlocklist: new Set([NAMEPLATE_ID])}) as never,
			},
			userGuildIds: async () => [],
			members: members(cleared),
			prefetchUsers: async () => {},
			finishFontDeletion: async () => {},
		});

		const result = await job.run({kind: 'blocked', guildId: blockedIn, nameplateId: NAMEPLATE_ID});

		expect(result.cleared).toBe(PER_GUILD);
		expect(cleared.every((entry) => entry.startsWith(`${blockedIn}:`))).toBe(true);
		expect(executor.reads.get('nameplate_wearers') ?? 0).toBeLessThanOrEqual(3);
		expect(await nameplates.countWearers(NAMEPLATE_ID)).toBe((GUILDS - 1) * PER_GUILD);
	});
});
