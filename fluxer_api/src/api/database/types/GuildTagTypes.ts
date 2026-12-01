// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID, UserID} from '@app/api/BrandedTypes';

/**
 * `user_guild_tags`, `PRIMARY KEY ((user_id))`: the community whose tag a user wears (community tags,
 * charles/fluxer-native#1530). No row means none. Only the community id is stored: the text and badge are read from
 * the community's row whenever the user is serialised.
 */
export interface UserGuildTagRow {
	user_id: UserID;
	guild_id: GuildID;
	worn_at: Date;
	/** The community's `tag_generation` when it was put on: worn only while the community's is the same. */
	tag_generation?: bigint | null;
}

export const USER_GUILD_TAG_COLUMNS = [
	'user_id',
	'guild_id',
	'worn_at',
	'tag_generation',
] as const satisfies ReadonlyArray<keyof UserGuildTagRow>;

/**
 * `guild_tag_wearers`, `PRIMARY KEY ((guild_id), user_id)`: who wears each community's tag, written in the same
 * batch as `user_guild_tags`, so a removal walks the community's wearers and never the instance's users.
 */
export interface GuildTagWearerRow {
	guild_id: GuildID;
	user_id: UserID;
}

export const GUILD_TAG_WEARER_COLUMNS = ['guild_id', 'user_id'] as const satisfies ReadonlyArray<
	keyof GuildTagWearerRow
>;
