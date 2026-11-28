// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID, UserID} from '@app/api/BrandedTypes';
import {perLimit, WEARER_PAGE_SIZE} from '@app/api/cosmetics/WearerPaging';
import {deleteOneOrMany, fetchMany, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {GuildPersonalWearerRow, UserNameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {GuildPersonalNameplateWearers, UserNameplates} from '@app/api/Tables';
import {PERSONAL_NAMEPLATES_CEILING} from '@fluxer/constants/src/CosmeticsConstants';

const LIST_SLOTS = UserNameplates.select({
	where: UserNameplates.where.eq('user_id'),
	limit: PERSONAL_NAMEPLATES_CEILING,
});
const GUILD_WEARERS_FIRST = perLimit((limit) =>
	GuildPersonalNameplateWearers.select({where: GuildPersonalNameplateWearers.where.eq('guild_id'), limit}),
);
const GUILD_WEARERS_AFTER = perLimit((limit) =>
	GuildPersonalNameplateWearers.select({
		where: [GuildPersonalNameplateWearers.where.eq('guild_id'), GuildPersonalNameplateWearers.where.gt('user_id')],
		limit,
	}),
);

/**
 * Personal banners (personal banners spec section 5.1): `user_nameplates` holds a user's slots, at most
 * `PERSONAL_NAMEPLATES_CEILING` of them, and `guild_personal_nameplate_wearers` lists who wears a personal banner
 * in each community. Every read pins its partition and has a limit, so the Postgres key-value backend plans it as
 * a key-prefix range; no read of a whole partition is unbounded.
 */
export class PersonalNameplateRepository {
	/** The user's slots in slot order: one partition read, limited to `PERSONAL_NAMEPLATES_CEILING` rows. */
	async listSlots(userId: UserID): Promise<Array<UserNameplateRow>> {
		const rows = await fetchMany<UserNameplateRow>(LIST_SLOTS.bind({user_id: userId}));
		return rows.sort((left, right) => left.slot - right.slot);
	}

	/** One slot, from `listSlots` (at most `PERSONAL_NAMEPLATES_CEILING` rows); there is no secondary index. */
	async getSlot(userId: UserID, slot: number): Promise<UserNameplateRow | null> {
		return (await this.listSlots(userId)).find((row) => row.slot === slot) ?? null;
	}

	async upsertSlot(row: UserNameplateRow): Promise<void> {
		await upsertOne(UserNameplates.upsertAll(row));
	}

	/** Deletes every slot row of the user. Account deletion only: a slot's id otherwise lives as long as the account. */
	async deleteAllSlots(userId: UserID): Promise<void> {
		await deleteOneOrMany(UserNameplates.deletePartition({user_id: userId}));
	}

	async addGuildWearer(guildId: GuildID, userId: UserID, nameplateId: bigint): Promise<void> {
		await upsertOne(
			GuildPersonalNameplateWearers.insert({guild_id: guildId, user_id: userId, nameplate_id: nameplateId}),
		);
	}

	async removeGuildWearer(guildId: GuildID, userId: UserID): Promise<void> {
		await deleteOneOrMany(GuildPersonalNameplateWearers.deleteByPk({guild_id: guildId, user_id: userId}));
	}

	/**
	 * One page of the community's personal banner wearers in `user_id` order; pass the last row's user id to
	 * continue. A later page reads from after that cursor (`user_id > ?`), never from the first row again.
	 */
	async listGuildWearers(
		guildId: GuildID,
		afterUserId?: UserID,
		limit = WEARER_PAGE_SIZE,
	): Promise<Array<GuildPersonalWearerRow>> {
		const pageSize = Math.max(1, Math.floor(limit));
		if (afterUserId === undefined) {
			return fetchMany<GuildPersonalWearerRow>(GUILD_WEARERS_FIRST(pageSize).bind({guild_id: guildId}));
		}
		return fetchMany<GuildPersonalWearerRow>(
			GUILD_WEARERS_AFTER(pageSize).bind({guild_id: guildId, user_id: afterUserId}),
		);
	}
}
