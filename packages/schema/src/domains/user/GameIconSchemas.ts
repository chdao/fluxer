// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	GAME_ICON_HASH_PATTERN,
	GAME_ICON_STATES,
	STEAM_APP_ID_MAX,
	STEAM_APP_ID_MIN,
} from '@fluxer/constants/src/GameIconConstants';
import {createQueryIntegerType} from '@fluxer/schema/src/primitives/QueryValidators';
import {z} from 'zod';

/**
 * Game icons (the game icons design, spec 5.2, 6.6 and 6.7). A viewer only ever gets `{source, hash}`: the
 * Steam app id a player sends is never republished.
 */

/** A stored game icon, served at `game-icons/<source>/<hash>.webp` on the media host. */
export const GameIconRef = z
	.object({
		source: z.literal('steam').describe('Where the icon comes from: the media path segment after game-icons/'),
		hash: z
			.string()
			.regex(GAME_ICON_HASH_PATTERN)
			.describe('The stored icon: 16 lowercase hex characters, the first 64 bits of the SHA-256 of the WebP'),
		cover: z
			.string()
			.regex(GAME_ICON_HASH_PATTERN)
			.optional()
			.describe(
				'The stored cover picture (the top square of the Steam library capsule, 128x128): 16 lowercase hex characters, made like hash, served at game-icons/<source>/<cover>.webp. Absent when there is no usable cover',
			),
	})
	.describe('The icon of the game being played');

export type GameIconRef = z.infer<typeof GameIconRef>;

/**
 * `POST /game-icons/steam/lookup`: the caller's own lookup. The id is in the body, never in the URL, so edge
 * access logs cannot pair a user with the game they play. A strict JSON integer: no string, no float.
 */
export const OwnGameIconLookupRequest = z
	.object({
		app_id: z
			.number()
			.int()
			.min(STEAM_APP_ID_MIN)
			.max(STEAM_APP_ID_MAX)
			.describe(`The Steam app id (${STEAM_APP_ID_MIN}-${STEAM_APP_ID_MAX}), as a JSON integer`),
	})
	.describe('The Steam app to look up');

export type OwnGameIconLookupRequest = z.infer<typeof OwnGameIconLookupRequest>;

/** The answer of `POST /game-icons/steam/lookup`. */
export const OwnGameIconResponse = z
	.object({
		icon: GameIconRef.nullable().describe('The stored icon of this app, or null when there is none (yet)'),
	})
	.describe('The stored icon of a Steam app');

export type OwnGameIconResponse = z.infer<typeof OwnGameIconResponse>;

/**
 * Canonical decimal digits only, checked before the number is made: `z.coerce.number()` alone would also take
 * `0x10`, `1e3`, `+5`, ` 42 ` and `001145360`, so one app would have many spellings.
 */
const STEAM_APP_ID_PATTERN = /^[1-9][0-9]{0,9}$/;

export const SteamAppIdType = z
	.string()
	.regex(STEAM_APP_ID_PATTERN)
	.pipe(z.coerce.number<string>().int().min(STEAM_APP_ID_MIN).max(STEAM_APP_ID_MAX))
	.describe(`The Steam app id (${STEAM_APP_ID_MIN}-${STEAM_APP_ID_MAX}), in decimal without leading zeros`);

export const SteamAppIdParam = z.object({
	app_id: SteamAppIdType,
});

export type SteamAppIdParam = z.infer<typeof SteamAppIdParam>;

const GameIconStateType = z.enum(GAME_ICON_STATES).describe('ok, none, failed or blocked');

/** Rows one admin list page answers by default, and at most. */
export const ADMIN_GAME_ICON_LIST_DEFAULT_LIMIT = 1_000;
export const ADMIN_GAME_ICON_LIST_MAX_LIMIT = 5_000;

/** `GET /admin/game-icons?source=steam&state=&limit=&after=` */
export const AdminGameIconQuery = z.object({
	source: z.literal('steam').default('steam').describe('Where the icons come from; only steam'),
	state: GameIconStateType.optional().describe('Only the rows in this state'),
	limit: createQueryIntegerType({
		defaultValue: ADMIN_GAME_ICON_LIST_DEFAULT_LIMIT,
		minValue: 1,
		maxValue: ADMIN_GAME_ICON_LIST_MAX_LIMIT,
	}).describe(
		`Rows to answer at most (1-${ADMIN_GAME_ICON_LIST_MAX_LIMIT}, default ${ADMIN_GAME_ICON_LIST_DEFAULT_LIMIT}); fewer means the last page`,
	),
	after: SteamAppIdType.optional().describe(
		'Only rows with an app id above this one: the app_id of the last row of the previous page',
	),
});

export type AdminGameIconQuery = z.infer<typeof AdminGameIconQuery>;

/** One `game_icons` row, as the admin routes show it. It holds no user. */
export const AdminGameIconRow = z
	.object({
		source: z.literal('steam').describe('Where the icon comes from'),
		app_id: z.string().describe('The Steam app id, as a string'),
		state: GameIconStateType,
		hash: z.string().nullable().describe('The stored icon, when the state is ok'),
		cover: z
			.string()
			.nullable()
			.describe('The stored cover picture, when the state is ok and Steam has a usable cover; null otherwise'),
		checked_at: z.string().nullable().describe('When Steam was last asked, as an ISO 8601 time'),
		next_check_at: z.string().nullable().describe('When Steam is asked again, as an ISO 8601 time'),
		failures: z.number().int().describe('Failed fetches in a row'),
	})
	.describe('A game icon row');

export type AdminGameIconRow = z.infer<typeof AdminGameIconRow>;

/** `POST /admin/game-icons/steam/{app_id}/unblock` */
export const AdminGameIconUnblockResponse = z
	.object({
		unblocked: z.boolean().describe('True when the row was blocked and is now gone; false when it was not blocked'),
	})
	.describe('The outcome of an unblock');

export type AdminGameIconUnblockResponse = z.infer<typeof AdminGameIconUnblockResponse>;

export const AdminGameIconListResponse = z.array(AdminGameIconRow).describe('The game icon rows');

export type AdminGameIconListResponse = z.infer<typeof AdminGameIconListResponse>;
