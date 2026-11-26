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

/** `guild_nameplates_by_id`, `PRIMARY KEY ((nameplate_id))`: wear checks and deletes. */
export interface NameplateByIdRow {
	nameplate_id: bigint;
	guild_id: bigint;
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
] as const satisfies ReadonlyArray<keyof NameplateByIdRow>;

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
