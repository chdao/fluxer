// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID, UserID} from '@app/api/BrandedTypes';
import {BatchBuilder, fetchMany, fetchOne, fetchPage} from '@app/api/database/CassandraQueryExecution';
import type {GuildTagWearerRow, UserGuildTagRow} from '@app/api/database/types/GuildTagTypes';
import type {GuildRow} from '@app/api/database/types/GuildTypes';
import {type GuildTagRecord, guildTagFromRow} from '@app/api/models/Guild';
import {Guilds, GuildTagWearers, UserGuildTags} from '@app/api/Tables';
import {GuildFeatures} from '@fluxer/constants/src/GuildConstants';
import {GUILD_TAG_BATCH} from '@fluxer/constants/src/GuildTagConstants';

const UNAVAILABLE_FEATURES: ReadonlySet<string> = new Set([
	GuildFeatures.UNAVAILABLE_FOR_EVERYONE,
	GuildFeatures.UNAVAILABLE_FOR_EVERYONE_BUT_STAFF,
	GuildFeatures.UNAVAILABLE_HIDDEN,
]);

/**
 * A community withheld from everyone (an enforcement: `UNAVAILABLE_FOR_EVERYONE`, `UNAVAILABLE_FOR_EVERYONE_BUT_STAFF`)
 * or hidden while its deletion is pending (`UNAVAILABLE_HIDDEN`): its tag is shown nowhere, and its tag card is 404.
 */
export function isGuildUnavailable(features: Iterable<string> | null | undefined): boolean {
	for (const feature of features ?? []) if (UNAVAILABLE_FEATURES.has(feature)) return true;
	return false;
}

/** The most ids one `IN (...)` read names; a longer list is read in chunks of this size. */
const READ_CHUNK = 100;

const GET_WORN = UserGuildTags.select({where: UserGuildTags.where.eq('user_id'), limit: 1});
const GET_MANY_WORN = UserGuildTags.select({where: UserGuildTags.where.in('user_id', 'user_ids')});
const SCAN_WORN = UserGuildTags.select({columns: ['user_id', 'guild_id']});
const GUILD_TAG_COLUMNS = [
	'guild_id',
	'tag_text',
	'tag_badge_emoji_id',
	'tag_badge_emoji_name',
	'tag_badge_animated',
	'tag_invite_code',
	'tag_generation',
	'features',
] as const;
const GET_MANY_GUILD_TAGS = Guilds.select({
	columns: GUILD_TAG_COLUMNS,
	where: Guilds.where.in('guild_id', 'guild_ids'),
});
const WEARERS_FIRST = GuildTagWearers.select({where: GuildTagWearers.where.eq('guild_id'), limit: GUILD_TAG_BATCH});
const WEARERS_AFTER = GuildTagWearers.select({
	where: [GuildTagWearers.where.eq('guild_id'), GuildTagWearers.where.gt('user_id')],
	limit: GUILD_TAG_BATCH,
});

function chunks<T>(values: ReadonlyArray<T>): Array<Array<T>> {
	const out: Array<Array<T>> = [];
	for (let start = 0; start < values.length; start += READ_CHUNK) out.push(values.slice(start, start + READ_CHUNK));
	return out;
}

/**
 * Community tags' storage (charles/fluxer-native#1530). The community's tag is on its `guilds` row; a user's choice
 * is `user_guild_tags` (one row per user, keyed by user id) and the wearer index `guild_tag_wearers` (one partition
 * per community). Both are written in one logged batch, so the index never disagrees with the choices for long. On
 * the Postgres key-value backend these are logical tables: no DDL, and a user without a row wears nothing.
 */
export class GuildTagRepository {
	async getWorn(userId: UserID): Promise<UserGuildTagRow | null> {
		return fetchOne<UserGuildTagRow>(GET_WORN.bind({user_id: userId}));
	}

	/**
	 * One page of a walk over every user's choice (a full table scan: the operator's reconcile only). Answers the page
	 * and the state to read the next one with, null after the last.
	 */
	async scanWorn(
		pageSize: number,
		pageState: string | null,
	): Promise<{rows: Array<Pick<UserGuildTagRow, 'user_id' | 'guild_id'>>; pageState: string | null}> {
		const page = await fetchPage<UserGuildTagRow>(SCAN_WORN.bind({}), undefined, {pageSize, pageState});
		return {rows: page.rows, pageState: page.pageState};
	}

	/** The rows of these users who wear a tag, in no particular order; one key read per 100 ids. */
	async getManyWorn(userIds: ReadonlyArray<UserID>): Promise<Array<UserGuildTagRow>> {
		const unique = [...new Set(userIds)];
		const pages = await Promise.all(
			chunks(unique).map((chunk) => fetchMany<UserGuildTagRow>(GET_MANY_WORN.bind({user_ids: chunk}))),
		);
		return pages.flat();
	}

	/**
	 * The tags of these communities by id, as shown on users: null for a community without a row, without a tag, or
	 * unavailable (`isGuildUnavailable`).
	 */
	async getManyGuildTags(guildIds: ReadonlyArray<GuildID>): Promise<Map<GuildID, GuildTagRecord | null>> {
		const unique = [...new Set(guildIds)];
		const pages = await Promise.all(
			chunks(unique).map((chunk) => fetchMany<Partial<GuildRow>>(GET_MANY_GUILD_TAGS.bind({guild_ids: chunk}))),
		);
		const result = new Map<GuildID, GuildTagRecord | null>(unique.map((id) => [id, null]));
		for (const row of pages.flat()) {
			if (row.guild_id === undefined) continue;
			result.set(row.guild_id, isGuildUnavailable(row.features) ? null : guildTagFromRow(row));
		}
		return result;
	}

	/**
	 * Records that the user wears `guildId`'s tag: their row, the new community's index row, and (when they wore
	 * another one) the old community's index row deleted, in one logged batch.
	 */
	async wear(
		userId: UserID,
		guildId: GuildID,
		generation: bigint,
		previous: GuildID | null,
		wornAt: Date,
	): Promise<void> {
		const batch = new BatchBuilder();
		if (previous !== null && previous !== guildId) {
			batch.addPrepared(GuildTagWearers.deleteByPk({guild_id: previous, user_id: userId}));
		}
		batch.addPrepared(
			UserGuildTags.upsertAll({user_id: userId, guild_id: guildId, worn_at: wornAt, tag_generation: generation}),
		);
		batch.addPrepared(GuildTagWearers.upsertAll({guild_id: guildId, user_id: userId}));
		await batch.execute();
	}

	/** Takes the user's tag off: their row and the community's index row, in one logged batch. */
	async clear(userId: UserID, guildId: GuildID): Promise<void> {
		const batch = new BatchBuilder();
		batch.addPrepared(UserGuildTags.deleteByPk({user_id: userId}));
		batch.addPrepared(GuildTagWearers.deleteByPk({guild_id: guildId, user_id: userId}));
		await batch.execute();
	}

	/** Deletes one index row only: an index row whose user's choice names another community (or none). */
	async removeStaleWearer(guildId: GuildID, userId: UserID): Promise<void> {
		const batch = new BatchBuilder();
		batch.addPrepared(GuildTagWearers.deleteByPk({guild_id: guildId, user_id: userId}));
		await batch.execute();
	}

	/**
	 * One page (`GUILD_TAG_BATCH` rows) of the community's wearer index in `user_id` order; pass the last row's user id
	 * to continue from after it. Every read pins the partition.
	 */
	async listWearers(guildId: GuildID, afterUserId?: UserID): Promise<Array<GuildTagWearerRow>> {
		if (afterUserId === undefined) return fetchMany<GuildTagWearerRow>(WEARERS_FIRST.bind({guild_id: guildId}));
		return fetchMany<GuildTagWearerRow>(WEARERS_AFTER.bind({guild_id: guildId, user_id: afterUserId}));
	}
}
