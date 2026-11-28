// SPDX-License-Identifier: AGPL-3.0-or-later

import {pageWearers, perLimit, WEARER_PAGE_SIZE, type WearerQueries} from '@app/api/cosmetics/WearerPaging';
import {
	BatchBuilder,
	deleteOneOrMany,
	fetchMany,
	fetchOne,
	fetchPage,
	upsertOne,
} from '@app/api/database/CassandraQueryExecution';
import {Db, nextVersion} from '@app/api/database/CassandraTypes';
import type {NameplateByIdRow, NameplateRow, WearerKey, WearerRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildNameplates, GuildNameplatesById, NameplateWearers} from '@app/api/Tables';
import {PERSONAL_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';

const LIST_BY_GUILD = GuildNameplates.select({where: GuildNameplates.where.eq('guild_id')});
const GET_IN_GUILD = GuildNameplates.select({
	where: [GuildNameplates.where.eq('guild_id'), GuildNameplates.where.eq('nameplate_id')],
	limit: 1,
});
const GET_BY_ID = GuildNameplatesById.select({where: GuildNameplatesById.where.eq('nameplate_id'), limit: 1});
const GET_MANY_BY_ID = GuildNameplatesById.select({
	where: GuildNameplatesById.where.in('nameplate_id', 'nameplate_ids'),
});
/** Every by-id row, one page at a time: the one walk over all banners (the name banner stills backfill). */
const SCAN_BY_ID = GuildNameplatesById.select({});
/** The most ids one `getManyById` statement names; a longer list is read in chunks of this size. */
export const BY_ID_READ_CHUNK = 100;
const WEARERS_IN_GUILD_FIRST = perLimit((limit) =>
	NameplateWearers.select({
		where: [NameplateWearers.where.eq('nameplate_id'), NameplateWearers.where.eq('guild_id')],
		limit,
	}),
);
const COUNT_WEARERS = NameplateWearers.selectCount({where: NameplateWearers.where.eq('nameplate_id')});
const WEARER_QUERIES: WearerQueries = {
	first: perLimit((limit) => NameplateWearers.select({where: NameplateWearers.where.eq('nameplate_id'), limit})),
	sameGuildAfter: perLimit((limit) =>
		NameplateWearers.select({
			where: [
				NameplateWearers.where.eq('nameplate_id'),
				NameplateWearers.where.eq('guild_id'),
				NameplateWearers.where.gt('user_id'),
			],
			limit,
		}),
	),
	laterGuilds: perLimit((limit) =>
		NameplateWearers.select({
			where: [NameplateWearers.where.eq('nameplate_id'), NameplateWearers.where.gt('guild_id')],
			limit,
		}),
	),
};

/**
 * Banners (spec section 5.1): `guild_nameplates` is the per-owner list (partition 0 is the instance
 * catalogue), `guild_nameplates_by_id` serves wear checks and deletes, and `nameplate_wearers`
 * finds wearers without scanning members. Every statement is a key or key-prefix read, so the
 * Postgres key-value backend plans it without a scan.
 */
export class NameplateRepository {
	async create(row: NameplateRow): Promise<void> {
		const batch = new BatchBuilder();
		batch.addPrepared(GuildNameplates.upsertAll(row));
		batch.addPrepared(GuildNameplatesById.upsertAll(byIdRow(row)));
		await batch.execute();
	}

	async getById(id: bigint): Promise<NameplateByIdRow | null> {
		return fetchOne<NameplateByIdRow>(GET_BY_ID.bind({nameplate_id: id}));
	}

	/**
	 * One page of every banner's by-id row (instance, community and personal), for a one-off walk over all of them.
	 * A full table scan, paged by the backend: only the operator-triggered stills backfill uses it.
	 */
	async scanByIdPage(
		pageSize: number,
		pageState: string | null,
	): Promise<{rows: Array<NameplateByIdRow>; pageState: string | null}> {
		const page = await fetchPage<NameplateByIdRow>(SCAN_BY_ID.bind({}), undefined, {pageSize, pageState});
		return {rows: page.rows, pageState: page.pageState};
	}

	/**
	 * The by-id rows of these ids, in no particular order; an id without a row is left out. One key read per
	 * `BY_ID_READ_CHUNK` ids (`nameplate_id IN (...)`, planned as row keys).
	 */
	async getManyById(ids: ReadonlyArray<bigint>): Promise<Array<NameplateByIdRow>> {
		const unique = [...new Set(ids)];
		const chunks: Array<Array<bigint>> = [];
		for (let start = 0; start < unique.length; start += BY_ID_READ_CHUNK) {
			chunks.push(unique.slice(start, start + BY_ID_READ_CHUNK));
		}
		const pages = await Promise.all(
			chunks.map((chunk) => fetchMany<NameplateByIdRow>(GET_MANY_BY_ID.bind({nameplate_ids: chunk}))),
		);
		return pages.flat();
	}

	/**
	 * Writes a personal banner's by-id row (personal banners spec section 5.1): `guild_id = PERSONAL_SCOPE`, its
	 * owner and its slot, and no `guild_nameplates` row (personal banners are listed per user, from
	 * `user_nameplates`). A slot's id is stable, so the slot never changes after this write.
	 */
	async createPersonalById(row: NameplateByIdRow): Promise<void> {
		if (row.guild_id !== PERSONAL_SCOPE || row.owner_id == null || row.slot == null) {
			throw new Error('A personal by-id row needs guild_id PERSONAL_SCOPE, an owner and a slot');
		}
		await upsertOne(GuildNameplatesById.upsertAll(row));
	}

	/**
	 * Changes a personal banner's picture or availability, on its by-id row only. Returns false, writing nothing,
	 * when the id has no personal row (never a community or instance row). A patch writes a missing row, so a
	 * row that vanished between the read and the write is read back and the partial row it leaves is deleted.
	 */
	async setPersonalById(
		id: bigint,
		fields: Pick<NameplateByIdRow, 'hash' | 'animated' | 'available'>,
	): Promise<boolean> {
		if (!isPersonal(await this.getById(id))) return false;
		await upsertOne(
			GuildNameplatesById.patchByPk(
				{nameplate_id: id},
				{hash: Db.set(fields.hash), animated: Db.set(fields.animated), available: Db.set(fields.available)},
			),
		);
		const written = await this.getById(id);
		if (isPersonal(written)) return true;
		if (written) await deleteOneOrMany(GuildNameplatesById.deleteByPk({nameplate_id: id}));
		return false;
	}

	async get(guildId: bigint, id: bigint): Promise<NameplateRow | null> {
		return fetchOne<NameplateRow>(GET_IN_GUILD.bind({guild_id: guildId, nameplate_id: id}));
	}

	async listByGuild(guildId: bigint): Promise<Array<NameplateRow>> {
		return fetchMany<NameplateRow>(LIST_BY_GUILD.bind({guild_id: guildId}));
	}

	/**
	 * Renames a banner (its image is immutable). Returns the new row, or null if there is none. A patch writes
	 * a missing row, so a delete that lands between the read and the write would leave a partial row: the row is
	 * read back, and one without its hash is deleted (the delete wins).
	 */
	async rename(guildId: bigint, id: bigint, name: string): Promise<NameplateRow | null> {
		const current = await this.get(guildId, id);
		if (!current) return null;
		const version = nextVersion(current.version);
		await upsertOne(
			GuildNameplates.patchByPk({guild_id: guildId, nameplate_id: id}, {name: Db.set(name), version: Db.set(version)}),
		);
		const written = await this.get(guildId, id);
		if (!isWhole(written)) {
			if (written) await deleteOneOrMany(GuildNameplates.deleteByPk({guild_id: guildId, nameplate_id: id}));
			return null;
		}
		return written;
	}

	/**
	 * Hides a banner from wear checks and lists while its wearers are being cleared. Returns false when there is
	 * no banner. As in `rename`, a delete racing the write wins: a partial row it would leave is deleted.
	 */
	async markUnavailable(guildId: bigint, id: bigint): Promise<boolean> {
		const current = await this.get(guildId, id);
		if (!current) return false;
		const batch = new BatchBuilder();
		batch.addPrepared(
			GuildNameplates.patchByPk(
				{guild_id: guildId, nameplate_id: id},
				{available: Db.set(false), version: Db.set(nextVersion(current.version))},
			),
		);
		batch.addPrepared(GuildNameplatesById.patchByPk({nameplate_id: id}, {available: Db.set(false)}));
		await batch.execute();
		const [written, writtenById] = await Promise.all([this.get(guildId, id), this.getById(id)]);
		if (isWhole(written) && isWhole(writtenById)) return true;
		const cleanup = new BatchBuilder();
		if (written) cleanup.addPrepared(GuildNameplates.deleteByPk({guild_id: guildId, nameplate_id: id}));
		if (writtenById) cleanup.addPrepared(GuildNameplatesById.deleteByPk({nameplate_id: id}));
		await cleanup.execute();
		return false;
	}

	/** Deletes the banner rows. Wearer rows are cleared by the caller, through `listWearers`. */
	async delete(guildId: bigint, id: bigint): Promise<void> {
		const batch = new BatchBuilder();
		batch.addPrepared(GuildNameplates.deleteByPk({guild_id: guildId, nameplate_id: id}));
		batch.addPrepared(GuildNameplatesById.deleteByPk({nameplate_id: id}));
		await batch.execute();
	}

	async addWearer(id: bigint, guildId: bigint, userId: bigint): Promise<void> {
		await upsertOne(NameplateWearers.insert({nameplate_id: id, guild_id: guildId, user_id: userId}));
	}

	async removeWearer(id: bigint, guildId: bigint, userId: bigint): Promise<void> {
		await deleteOneOrMany(NameplateWearers.deleteByPk({nameplate_id: id, guild_id: guildId, user_id: userId}));
	}

	/** One page of wearers in `(guild_id, user_id)` order; pass the last row's key to continue. */
	async listWearers(id: bigint, afterKey?: WearerKey, limit = WEARER_PAGE_SIZE): Promise<Array<WearerRow>> {
		return pageWearers<WearerRow>(WEARER_QUERIES, {nameplate_id: id}, afterKey, limit);
	}

	/**
	 * One page of the wearers of a banner in one community, in `user_id` order; pass the last user id to
	 * continue. A key-prefix read (`nameplate_id = ? AND guild_id = ?`), so a block walks only that community.
	 */
	async listWearersInGuild(
		id: bigint,
		guildId: bigint,
		afterUserId?: bigint,
		limit = WEARER_PAGE_SIZE,
	): Promise<Array<WearerRow>> {
		const pageSize = Math.max(1, Math.floor(limit));
		if (afterUserId === undefined) {
			return fetchMany<WearerRow>(WEARERS_IN_GUILD_FIRST(pageSize).bind({nameplate_id: id, guild_id: guildId}));
		}
		return fetchMany<WearerRow>(
			WEARER_QUERIES.sameGuildAfter(pageSize).bind({nameplate_id: id, guild_id: guildId, user_id: afterUserId}),
		);
	}

	async countWearers(id: bigint): Promise<number> {
		const result = await fetchOne<{count: bigint | number}>(COUNT_WEARERS.bind({nameplate_id: id}));
		return result ? Number(result.count) : 0;
	}
}

/** A row a patch did not create from nothing: every banner row is written with its hash. */
function isWhole<T extends {hash?: string | null}>(row: T | null): row is T {
	return row != null && row.hash != null;
}

/** A personal banner's by-id row, whole: its scope and its owner. */
function isPersonal(row: NameplateByIdRow | null): row is NameplateByIdRow {
	return row != null && row.guild_id === PERSONAL_SCOPE && row.owner_id != null && row.hash != null;
}

/** A community or instance banner's by-id row: it has no owner and no slot. */
function byIdRow(row: NameplateRow): NameplateByIdRow {
	return {
		nameplate_id: row.nameplate_id,
		guild_id: row.guild_id,
		owner_id: null,
		slot: null,
		hash: row.hash,
		animated: row.animated,
		available: row.available,
	};
}
