// SPDX-License-Identifier: AGPL-3.0-or-later

import {deleteOneOrMany, fetchMany, fetchOne, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import {GameIcons} from '@app/api/Tables';
import type {GameIconSource} from '@fluxer/constants/src/GameIconConstants';

const GET_ICON = GameIcons.select({
	where: [GameIcons.where.eq('source'), GameIcons.where.eq('app_id')],
	limit: 1,
});
const LIST_ICONS = GameIcons.select({where: GameIcons.where.eq('source')});

function firstPageQuery(limit: number) {
	return GameIcons.select({
		where: GameIcons.where.eq('source'),
		orderBy: {col: 'app_id', direction: 'ASC'},
		limit,
	});
}

function pageAfterQuery(limit: number) {
	return GameIcons.select({
		where: [GameIcons.where.eq('source'), GameIcons.where.gt('app_id')],
		orderBy: {col: 'app_id', direction: 'ASC'},
		limit,
	});
}

/**
 * A row as read: the cover columns of a row written before covers existed (or by an API that predates them)
 * are absent and read as null, so every row the service sees has all of its columns.
 */
function withCoverColumns(row: GameIconRow): GameIconRow {
	return {
		...row,
		cover_hash: row.cover_hash ?? null,
		steam_cover: row.steam_cover ?? null,
		retired_cover_hash: row.retired_cover_hash ?? null,
		retired_cover_at: row.retired_cover_at ?? null,
	};
}

/**
 * The `game_icons` table (game icons design, spec section 6.1): one partition per source, one row per app.
 * One row is a key read and the admin list and the daily sweep are one partition read, so the Postgres
 * key-value backend plans every statement without a scan.
 */
export class GameIconRepository {
	async get(source: GameIconSource, appId: bigint): Promise<GameIconRow | null> {
		const row = await fetchOne<GameIconRow>(GET_ICON.bind({source, app_id: appId}));
		return row ? withCoverColumns(row) : null;
	}

	/** Writes every column of the row, so a column set to null is cleared. */
	async upsert(row: GameIconRow): Promise<void> {
		await upsertOne(GameIcons.upsertAll(row));
	}

	/** Removes one row: an unblocked app, or a `none`/`failed` row nobody has played for 90 days. */
	async delete(source: GameIconSource, appId: bigint): Promise<void> {
		await deleteOneOrMany(GameIcons.deleteByPk({source, app_id: appId}));
	}

	/** The whole partition of one source, in `app_id` order. */
	async list(source: GameIconSource): Promise<Array<GameIconRow>> {
		return (await fetchMany<GameIconRow>(LIST_ICONS.bind({source}))).map(withCoverColumns);
	}

	/** At most `limit` rows of one source with an `app_id` above `after` (from the first with `null`), in order. */
	async listPage(source: GameIconSource, after: bigint | null, limit: number): Promise<Array<GameIconRow>> {
		const rows =
			after === null
				? await fetchMany<GameIconRow>(firstPageQuery(limit).bind({source}))
				: await fetchMany<GameIconRow>(pageAfterQuery(limit).bind({source, app_id: after}));
		return rows.map(withCoverColumns);
	}
}
