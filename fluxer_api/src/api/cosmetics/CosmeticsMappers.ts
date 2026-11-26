// SPDX-License-Identifier: AGPL-3.0-or-later

import type {CosmeticFontRow, NameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import type {
	AdminCosmeticFontResponse,
	CosmeticFontResponse,
	NameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import type {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';

/** What a community list adds to a banner: its uploader and how many memberships wear it. */
export interface NameplateListExtras {
	user?: UserPartialResponse;
	wornBy?: number;
	/** Admin lists only: whether the banner is listed (false while its deletion is unfinished). */
	available?: boolean;
}

/**
 * Maps a banner row to the `Nameplate` shape (spec 5.4). The owning guild id is only for callers that may
 * see it (the owning community's members and admins); instance banners have `guild_id: null`.
 */
export function mapNameplateToResponse(row: NameplateRow, extras: NameplateListExtras = {}): NameplateResponse {
	const response: NameplateResponse = {
		id: row.nameplate_id.toString(),
		guild_id: row.guild_id === INSTANCE_SCOPE ? null : row.guild_id.toString(),
		name: row.name,
		asset: row.hash,
		animated: row.animated,
	};
	if (extras.user) response.user = extras.user;
	if (extras.wornBy !== undefined) response.worn_by = extras.wornBy;
	if (extras.available !== undefined) response.available = extras.available;
	return response;
}

/** The audit snapshot of a banner: what a moderator reads in the log, never the image bytes. */
export function serializeNameplateForAudit(row: NameplateRow): Record<string, unknown> {
	return {
		nameplate_id: row.nameplate_id.toString(),
		name: row.name,
		hash: row.hash,
		animated: row.animated,
		creator_id: row.creator_id.toString(),
	};
}

/** Maps a font row to the `Font` shape (spec 5.4). */
export function mapCosmeticFontToResponse(row: CosmeticFontRow): CosmeticFontResponse {
	return {
		id: row.font_id.toString(),
		display_name: row.display_name,
		family: row.family,
		asset: row.hash,
		format: row.format,
		licence: row.licence,
		licence_url: row.licence_url,
		attribution: row.attribution,
	};
}

/** The admin view of a font: the `Font` shape and whether it is available. */
export function mapCosmeticFontToAdminResponse(row: CosmeticFontRow): AdminCosmeticFontResponse {
	return {...mapCosmeticFontToResponse(row), available: row.available};
}
