// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {getKvMeta} from '@app/api/database/CassandraMetaRegistry';
import {
	type CassandraQueryExecutorForTesting,
	setCassandraQueryExecutorForTesting,
} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, KvQueryMeta, PreparedQuery} from '@app/api/database/CassandraTypes';
import {buildCandidatePlan, keyFromColumns} from '@app/api/database/PostgresKvQueryExecutor';
import type {GuildMemberRow, GuildRow} from '@app/api/database/types/GuildTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import {afterEach, beforeEach, describe, expect, test} from 'vitest';

interface Recorded {
	meta: KvQueryMeta;
	params: CassandraParams;
}

const COSMETICS_TABLES = new Set([
	'guild_nameplates',
	'guild_nameplates_by_id',
	'nameplate_wearers',
	'font_wearers',
	'cosmetic_fonts',
]);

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

describe('cosmetics on the Postgres key-value backend', () => {
	let recorder: RecordingExecutor;
	beforeEach(() => {
		recorder = new RecordingExecutor();
		setCassandraQueryExecutorForTesting(recorder);
	});
	afterEach(() => {
		setCassandraQueryExecutorForTesting(new InMemoryCassandraQueryExecutor());
	});

	test('cosmetics_queries_are_planned_by_postgres_kv', async () => {
		const nameplates = new NameplateRepository();
		const fonts = new CosmeticFontRepository();
		const guildId = 1420000000000000001n;
		const nameplateId = 1420000000000000500n;
		const fontId = 1420000000000000700n;
		const userId = 1420000000000000100n;

		await nameplates.create({
			guild_id: guildId,
			nameplate_id: nameplateId,
			name: 'Aurora',
			hash: '1f2e3d4c',
			animated: false,
			size_bytes: 10,
			creator_id: userId,
			created_at: new Date(),
			available: true,
			version: 1,
		});
		await nameplates.getById(nameplateId);
		await nameplates.get(guildId, nameplateId);
		await nameplates.listByGuild(guildId);
		await nameplates.listByGuild(INSTANCE_SCOPE);
		await nameplates.rename(guildId, nameplateId, 'Borealis');
		await nameplates.markUnavailable(guildId, nameplateId);
		await nameplates.addWearer(nameplateId, guildId, userId);
		await nameplates.listWearers(nameplateId);
		await nameplates.listWearers(nameplateId, {guild_id: guildId, user_id: userId});
		await nameplates.listWearersInGuild(nameplateId, guildId);
		await nameplates.listWearersInGuild(nameplateId, guildId, userId);
		await nameplates.countWearers(nameplateId);
		await nameplates.removeWearer(nameplateId, guildId, userId);
		await nameplates.delete(guildId, nameplateId);

		await fonts.create({
			scope: INSTANCE_SCOPE,
			font_id: fontId,
			display_name: 'Cosmetics Sans',
			family: 'Cosmetics Sans',
			hash: '9a8b7c6d',
			format: 'ttf',
			size_bytes: 10,
			licence: 'OFL-1.1',
			licence_url: 'https://openfontlicense.org',
			attribution: 'Authors',
			created_at: new Date(),
			available: true,
			version: 1,
		});
		await fonts.get(fontId);
		await fonts.list();
		await fonts.update(fontId, {display_name: 'Cosmetic Sans'});
		await fonts.addWearer(fontId, guildId, userId);
		await fonts.listWearers(fontId);
		await fonts.listWearers(fontId, {guild_id: guildId, user_id: userId});
		await fonts.removeWearer(fontId, guildId, userId);
		await fonts.delete(fontId);

		const guilds = new GuildRepository();
		const memberRow: GuildMemberRow = {
			guild_id: createGuildID(guildId),
			user_id: createUserID(userId),
			joined_at: new Date(),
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
		await guilds.upsertMember(memberRow);
		await guilds.upsertMember(
			{
				...memberRow,
				nameplate_id: nameplateId,
				nameplate_hash: '1f2e3d4c',
				nameplate_source_guild_id: guildId,
				name_font_id: fontId,
				name_font_hash: '9a8b7c6d',
			},
			memberRow,
		);
		await guilds.getMember(createGuildID(guildId), createUserID(userId));
		// Removing the membership also deletes its wearer index rows (clearing jobs, Task 10).
		await guilds.deleteMember(createGuildID(guildId), createUserID(userId));
		await guilds.upsertPartial(createGuildID(guildId), {
			nameplate_blocklist: new Set([nameplateId]),
		} as Partial<GuildRow>);
		await guilds.findUnique(createGuildID(guildId));

		const cosmetics = recorder.recorded.filter((entry) => COSMETICS_TABLES.has(entry.meta.table.name));
		for (const table of COSMETICS_TABLES) {
			expect(
				cosmetics.some((entry) => entry.meta.table.name === table),
				`${table} is exercised`,
			).toBe(true);
		}
		expect(recorder.recorded.some((entry) => entry.meta.table.name === 'guild_members')).toBe(true);
		expect(recorder.recorded.some((entry) => entry.meta.table.name === 'guilds')).toBe(true);
		for (const entry of recorder.recorded) expectKeyOrRangeRead(entry);

		const memberPatches = recorder.recorded.filter(
			(entry) => entry.meta.table.name === 'guild_members' && entry.meta.action === 'patch',
		);
		expect(memberPatches.some((entry) => entry.params.nameplate_id === nameplateId)).toBe(true);
	});
});
