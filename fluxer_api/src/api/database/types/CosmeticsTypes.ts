// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Rows of the member cosmetics tables (spec section 5.1). Ids are snowflakes; a `guild_id` of
 * `INSTANCE_SCOPE` (0) means the instance catalogue, and `cosmetic_fonts.scope` is always 0.
 */

/** `guild_nameplates`, `PRIMARY KEY ((guild_id), nameplate_id)`. */
export interface NameplateRow {
	guild_id: bigint;
	nameplate_id: bigint;
	name: string;
	hash: string;
	animated: boolean;
	size_bytes: number;
	creator_id: bigint;
	created_at: Date;
	available: boolean;
	version: number;
}

export const NAMEPLATE_COLUMNS = [
	'guild_id',
	'nameplate_id',
	'name',
	'hash',
	'animated',
	'size_bytes',
	'creator_id',
	'created_at',
	'available',
	'version',
] as const satisfies ReadonlyArray<keyof NameplateRow>;

/**
 * `guild_nameplates_by_id`, `PRIMARY KEY ((nameplate_id))`: wear checks and deletes. A personal banner's row has
 * `guild_id = PERSONAL_SCOPE`, `owner_id` its user and `slot` its slot in `user_nameplates` (personal banners spec
 * section 5.1; the slot is copied here so resolve can apply the owner's limit from this row alone, section 5.5);
 * every other row has neither (`null`, or absent on rows written before personal banners).
 */
export interface NameplateByIdRow {
	nameplate_id: bigint;
	guild_id: bigint;
	owner_id?: bigint | null;
	slot?: number | null;
	hash: string;
	animated: boolean;
	available: boolean;
}

export const NAMEPLATE_BY_ID_COLUMNS = [
	'nameplate_id',
	'guild_id',
	'hash',
	'animated',
	'available',
	'owner_id',
	'slot',
] as const satisfies ReadonlyArray<keyof NameplateByIdRow>;

/**
 * A personal slot's life (personal banners spec section 5.1): `active` holds a picture; `deleting` is between a
 * delete and the end of its clearing job (the slot is not reused meanwhile); `empty` keeps the slot's id for the
 * next upload into it.
 */
export type UserNameplateState = 'active' | 'deleting' | 'empty';

/** `user_nameplates`, `PRIMARY KEY ((user_id), nameplate_id)`: a user's personal banner slots. */
export interface UserNameplateRow {
	user_id: bigint;
	nameplate_id: bigint;
	slot: number;
	/** Null once the slot is `empty`. */
	hash: string | null;
	animated: boolean;
	size_bytes: number;
	created_at: Date;
	updated_at: Date;
	state: UserNameplateState;
	version: number;
}

export const USER_NAMEPLATE_COLUMNS = [
	'user_id',
	'nameplate_id',
	'slot',
	'hash',
	'animated',
	'size_bytes',
	'created_at',
	'updated_at',
	'state',
	'version',
] as const satisfies ReadonlyArray<keyof UserNameplateRow>;

/**
 * `user_cosmetics_defaults`, `PRIMARY KEY ((user_id))`: the user's standing "Use in all communities" choice
 * (charles/fluxer-native#1541), worn in every community the user joins or creates afterwards. Each column is the
 * last "set everywhere" value of its field, null when that field was never set everywhere or was taken off
 * everywhere. The personal banner is named by its slot (the id is read from the slot when a membership is made),
 * and a community banner keeps its source community so leaving it, or the community withdrawing its banners from
 * other communities, can take the default off.
 */
export interface UserCosmeticsDefaultRow {
	user_id: bigint;
	nameplate_id?: bigint | null;
	/** `INSTANCE_SCOPE` for an instance banner, else the banner's community. */
	nameplate_source_guild_id?: bigint | null;
	name_font_id?: bigint | null;
	personal_slot?: number | null;
	flag?: string | null;
	/** A preset banner code (preset name banners); never set together with `flag`. Old rows read as none. */
	preset?: string | null;
	updated_at: Date;
}

export const USER_COSMETICS_DEFAULT_COLUMNS = [
	'user_id',
	'nameplate_id',
	'nameplate_source_guild_id',
	'name_font_id',
	'personal_slot',
	'flag',
	'preset',
	'updated_at',
] as const satisfies ReadonlyArray<keyof UserCosmeticsDefaultRow>;

/**
 * `guild_personal_nameplate_wearers`, `PRIMARY KEY ((guild_id), user_id)`: who wears a personal banner in a
 * community, so a display switch reaches each of them without scanning members.
 */
export interface GuildPersonalWearerRow {
	guild_id: bigint;
	user_id: bigint;
	nameplate_id: bigint;
}

export const GUILD_PERSONAL_WEARER_COLUMNS = ['guild_id', 'user_id', 'nameplate_id'] as const satisfies ReadonlyArray<
	keyof GuildPersonalWearerRow
>;

/** The clustering key of a wearer row, and the cursor of a wearer page. */
export interface WearerKey {
	guild_id: bigint;
	user_id: bigint;
}

/** `nameplate_wearers`, `PRIMARY KEY ((nameplate_id), guild_id, user_id)`. */
export interface NameplateWearerRow extends WearerKey {
	nameplate_id: bigint;
}

export type WearerRow = NameplateWearerRow;

export const NAMEPLATE_WEARER_COLUMNS = ['nameplate_id', 'guild_id', 'user_id'] as const satisfies ReadonlyArray<
	keyof NameplateWearerRow
>;

/** `font_wearers`, `PRIMARY KEY ((font_id), guild_id, user_id)`. */
export interface FontWearerRow extends WearerKey {
	font_id: bigint;
}

export const FONT_WEARER_COLUMNS = ['font_id', 'guild_id', 'user_id'] as const satisfies ReadonlyArray<
	keyof FontWearerRow
>;

export type CosmeticFontFormat = 'ttf' | 'otf';

/** `cosmetic_fonts`, `PRIMARY KEY ((scope), font_id)`; scope is always `INSTANCE_SCOPE`. */
export interface CosmeticFontRow {
	scope: bigint;
	font_id: bigint;
	display_name: string;
	family: string;
	hash: string;
	format: CosmeticFontFormat;
	size_bytes: number;
	licence: string;
	licence_url: string;
	attribution: string;
	created_at: Date;
	available: boolean;
	version: number;
}

export const COSMETIC_FONT_COLUMNS = [
	'scope',
	'font_id',
	'display_name',
	'family',
	'hash',
	'format',
	'size_bytes',
	'licence',
	'licence_url',
	'attribution',
	'created_at',
	'available',
	'version',
] as const satisfies ReadonlyArray<keyof CosmeticFontRow>;

/** The font fields an admin may change after upload; the bytes, family and hash are immutable. */
export type CosmeticFontMetaUpdate = Partial<
	Pick<CosmeticFontRow, 'display_name' | 'licence' | 'licence_url' | 'attribution' | 'available'>
>;
