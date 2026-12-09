// SPDX-License-Identifier: AGPL-3.0-or-later

import {deleteOneOrMany, fetchOne, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {UserCosmeticsDefaultRow} from '@app/api/database/types/CosmeticsTypes';
import {UserCosmeticsDefaults} from '@app/api/Tables';

const GET_DEFAULT = UserCosmeticsDefaults.select({where: UserCosmeticsDefaults.where.eq('user_id'), limit: 1});

/**
 * The standing "Use in all communities" choice (`user_cosmetics_defaults`, charles/fluxer-native#1541): one row per
 * user, keyed by user id. On the Postgres key-value backend it is a logical table: no DDL, and a user without a row
 * has no default.
 */
export class CosmeticsDefaultRepository {
	async get(userId: bigint): Promise<UserCosmeticsDefaultRow | null> {
		return fetchOne<UserCosmeticsDefaultRow>(GET_DEFAULT.bind({user_id: userId}));
	}

	/** Writes the whole row (every column: an unset field is null). */
	async put(row: UserCosmeticsDefaultRow): Promise<void> {
		await upsertOne(
			UserCosmeticsDefaults.upsertAll({
				user_id: row.user_id,
				nameplate_id: row.nameplate_id ?? null,
				nameplate_source_guild_id: row.nameplate_source_guild_id ?? null,
				name_font_id: row.name_font_id ?? null,
				personal_slot: row.personal_slot ?? null,
				flag: row.flag ?? null,
				preset: row.preset ?? null,
				updated_at: row.updated_at,
			}),
		);
	}

	async delete(userId: bigint): Promise<void> {
		await deleteOneOrMany(UserCosmeticsDefaults.deleteByPk({user_id: userId}));
	}
}
