// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Game icons: the square store icon of the game in a "Playing" activity, looked up once per game and served
 * from the instance's own media host. See fluxer_docs (game icons) and the game icons design, spec 5 and 6.
 */

/** Where an icon comes from. It is the owner segment of the media path `game-icons/<source>/<hash>.webp`. */
export const GAME_ICON_SOURCES = Object.freeze(['steam'] as const);
export type GameIconSource = (typeof GAME_ICON_SOURCES)[number];

/** The state of one `game_icons` row. */
export const GAME_ICON_STATES = Object.freeze(['ok', 'none', 'failed', 'blocked'] as const);
export type GameIconState = (typeof GAME_ICON_STATES)[number];

/** A Steam app id, as a client sends it in `steam_app_id`: a u32 above zero. */
export const STEAM_APP_ID_MIN = 1;
export const STEAM_APP_ID_MAX = 4_294_967_295;

/** A stored icon's hash: the first 64 bits of the SHA-256 of the stored WebP, as 16 lowercase hex characters. */
export const GAME_ICON_HASH_PATTERN = /^[0-9a-f]{16}$/;
/** Steam's `assets.community_icon`: 40 lowercase hex characters. Anything else is never put in a URL. */
export const STEAM_COMMUNITY_ICON_PATTERN = /^[0-9a-f]{40}$/;

/** The only hosts the server ever requests for a game icon or cover, over HTTPS on the default port. */
export const STEAM_LOOKUP_HOST = 'api.steampowered.com';
export const STEAM_IMAGE_HOST = 'shared.fastly.steamstatic.com';
export const STEAM_IMAGE_FALLBACK_HOST = 'cdn.akamai.steamstatic.com';
export const STEAM_ALLOWED_HOSTS: ReadonlyArray<string> = Object.freeze([
	STEAM_LOOKUP_HOST,
	STEAM_IMAGE_HOST,
	STEAM_IMAGE_FALLBACK_HOST,
]);

/** Largest GetItems answer read, in bytes. */
export const STEAM_LOOKUP_MAX_BYTES = 65_536;
/** Largest source image read, in bytes. */
export const GAME_ICON_SOURCE_MAX_BYTES = 65_536;
/** Each edge of a source image must lie within these bounds, in pixels. */
export const GAME_ICON_SOURCE_MIN_EDGE = 16;
export const GAME_ICON_SOURCE_MAX_EDGE = 256;
/** A stored icon is never larger than this edge, in pixels (and never enlarged). */
export const GAME_ICON_STORED_MAX_EDGE = 64;

/**
 * Game covers: the top square of Steam's library capsule (the 2:3 box art), stored next to the icon as
 * `game-icons/<source>/<cover>.webp`, its hash made like an icon's (`GAME_ICON_HASH_PATTERN`).
 *
 * Steam's `assets.library_capsule`: `library_600x900.jpg` or, for games whose art Steam has re-published,
 * `library_capsule.jpg` (Cyberpunk 2077, 2026-11-28), optionally under a 40-hex directory. Anything else is
 * never put in a URL. The file is requested from `STEAM_IMAGE_HOST` only, at
 * `/store_item_assets/steam/apps/<app id>/<library_capsule>`.
 */
export const STEAM_LIBRARY_CAPSULE_PATTERN = /^([0-9a-f]{40}\/)?(library_600x900|library_capsule)\.jpg$/;
/** Largest cover source read, in bytes (512 KiB). */
export const GAME_COVER_SOURCE_MAX_BYTES = 524_288;
/**
 * The only sizes a cover source may have, as `[width, height]`. Steam names the file 600x900 and serves it at
 * that size for some apps, but every recorded answer (2026-11-28, six apps) was 300x450: the same 2:3 picture
 * at half size (the 600x900 one is `library_capsule_2x`). Both are accepted, nothing else.
 */
export const GAME_COVER_SOURCE_SIZES: ReadonlyArray<readonly [number, number]> = Object.freeze([
	Object.freeze([600, 900] as const),
	Object.freeze([300, 450] as const),
]);
/** A stored cover's edge, in pixels: the source's top square (width by width) scaled to this. */
export const GAME_COVER_STORED_EDGE = 128;

/** Longest a validation waits for Steam inside the synchronous `validate_activities` RPC. */
export const GAME_ICON_VALIDATION_BUDGET_MS = 1_500;
/**
 * Longest a validation that has just written a new game's icon waits for its cover to be written too, so the
 * first activity can carry both. Never past what is left of `GAME_ICON_VALIDATION_BUDGET_MS`; a cover that is not
 * written by then is answered from the next activity update on (the icon is answered without it).
 */
export const GAME_COVER_VALIDATION_WAIT_MS = 600;
/** Lifetime of the single-flight lock `game_icon:<source>:<app_id>`, in seconds. */
export const GAME_ICON_LOCK_TTL_S = 30;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** When an `ok` row is checked again. */
export const GAME_ICON_OK_RECHECK_MS = 30 * DAY_MS;
/** When a `none` row (Steam has no icon for the app) is checked again. */
export const GAME_ICON_NONE_RECHECK_MS = 7 * DAY_MS;
/** A `failed` row is retried after this, doubling with each failure up to `GAME_ICON_FAILED_MAX_MS`. */
export const GAME_ICON_FAILED_BASE_MS = HOUR_MS;
export const GAME_ICON_FAILED_MAX_MS = DAY_MS;
/** The previous blob after an icon change is deleted this long after it was retired. */
export const GAME_ICON_RETIRED_KEEP_MS = 7 * DAY_MS;
/** Retry of a fetch refused because the instance budget was empty (not counted as a failure). */
export const GAME_ICON_BUDGET_EMPTY_RETRY_MS = 10 * MINUTE_MS;

/** Rows held per API process, and for how long. */
export const GAME_ICON_LRU_MAX = 10_000;
export const GAME_ICON_LRU_TTL_MS = 10 * MINUTE_MS;

/** New apps one user's validations may start a fetch for, per hour. */
export const GAME_ICON_USER_FETCHES_PER_HOUR = 20;
/** Requests to Steam the whole instance may make, per minute and per UTC day. */
export const GAME_ICON_STEAM_REQUESTS_PER_MINUTE = 30;
export const GAME_ICON_STEAM_REQUESTS_PER_DAY = 3_000;
/** `POST /game-icons/steam/lookup` calls per user, per minute. */
export const GAME_ICON_LOOKUP_PER_MINUTE = 30;
