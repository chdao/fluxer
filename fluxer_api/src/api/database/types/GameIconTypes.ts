// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GameIconSource, GameIconState} from '@fluxer/constants/src/GameIconConstants';

/**
 * `game_icons`, `PRIMARY KEY ((source), app_id)` (game icons design, spec section 6.1): one row per game, in
 * one partition per source. The table has no user column on purpose (spec section 5.4): it says which games
 * the instance has looked up, never who played them.
 */
export interface GameIconRow {
	source: GameIconSource;
	app_id: bigint;
	state: GameIconState;
	/** Our 16-hex hash of the stored WebP when `state` is `ok`. */
	hash: string | null;
	/** Steam's 40-hex `community_icon`, to notice a change. */
	steam_icon: string | null;
	checked_at: Date | null;
	next_check_at: Date | null;
	/** Consecutive failed fetches, for the doubling retry. */
	failures: number;
	/** The previous blob after an icon change, deleted by the daily sweep once it is 7 days old. */
	retired_hash: string | null;
	retired_at: Date | null;
	/**
	 * Our 16-hex hash of the stored cover WebP (the top square of Steam's library capsule), when the row is `ok`
	 * and Steam has a usable cover. Rows written before covers existed have none of the four cover columns; the
	 * repository reads them as null.
	 */
	cover_hash: string | null;
	/**
	 * Steam's `library_capsule` file name that `cover_hash` was made from, or that was refused (then
	 * `cover_hash` is null), to notice a change. Null when Steam named none, or none was tried yet.
	 */
	steam_cover: string | null;
	/** The previous cover blob after a cover change, deleted by the daily sweep once it is 7 days old. */
	retired_cover_hash: string | null;
	retired_cover_at: Date | null;
}

export const GAME_ICON_COLUMNS = [
	'source',
	'app_id',
	'state',
	'hash',
	'steam_icon',
	'checked_at',
	'next_check_at',
	'failures',
	'retired_hash',
	'retired_at',
	'cover_hash',
	'steam_cover',
	'retired_cover_hash',
	'retired_cover_at',
] as const satisfies ReadonlyArray<keyof GameIconRow>;
