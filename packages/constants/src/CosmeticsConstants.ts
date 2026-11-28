// SPDX-License-Identifier: AGPL-3.0-or-later

/** Default of the `max_guild_nameplates` limit. */
export const MAX_GUILD_NAMEPLATES = 20;
/** Default of the `nameplate_upload_max_size` limit, in bytes (4 MiB). */
export const NAMEPLATE_UPLOAD_MAX_SIZE = 4 * 1024 * 1024;
/** Default of the `member_cosmetics_everywhere_per_minute` limit: "Use in all communities" presses per user. */
export const MEMBER_COSMETICS_EVERYWHERE_PER_MINUTE = 3;
/** Default of the `member_cosmetics_saves_per_minute` limit: banner and font saves in a community, per user. */
export const MEMBER_COSMETICS_SAVES_PER_MINUTE = 10;
/** Most banners the instance catalogue (scope `INSTANCE_SCOPE`) may hold. */
export const MAX_INSTANCE_NAMEPLATES = 200;
/** Most name fonts the instance may hold. */
export const MAX_INSTANCE_FONTS = 24;
/** Largest font file accepted, in bytes (1 MiB). */
export const FONT_MAX_BYTES = 1_048_576;
/** Largest normalised banner kept in storage, in bytes (1.5 MiB). */
export const NAMEPLATE_STORED_MAX_BYTES = 1_572_864;
/** Most banners a community may block. */
export const MAX_NAMEPLATE_BLOCKLIST = 200;
/** Banner name length bounds, in characters. */
export const NAMEPLATE_NAME_MIN = 2;
export const NAMEPLATE_NAME_MAX = 32;
/** Every stored banner is exactly this size. */
export const NAMEPLATE_WIDTH = 640;
export const NAMEPLATE_HEIGHT = 128;
/** Smallest source picture accepted for a banner. */
export const NAMEPLATE_MIN_SOURCE: Readonly<{width: number; height: number}> = Object.freeze({width: 320, height: 64});
/**
 * Largest banner source accepted, in pixels per frame and across all frames, read from the image header before
 * any pixel is decoded (and passed to sharp as `limitInputPixels`). 8 Mi px per frame takes a 4K screenshot or
 * a 4096x2048 picture; 48 Mi px in all takes 150 frames of a 2x banner (1280x256). Anything larger is refused.
 */
export const NAMEPLATE_MAX_SOURCE_FRAME_PIXELS = 8 * 1024 * 1024;
export const NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS = 48 * 1024 * 1024;
/** Animated banners beyond these are refused, never truncated. */
export const NAMEPLATE_MAX_FRAMES = 150;
export const NAMEPLATE_MAX_DURATION_MS = 8000;
/** The scope id of the instance catalogue, where a community scope holds a guild id. */
export const INSTANCE_SCOPE = 0n;

/**
 * Personal name banners (the personal name banners design, spec 5). A personal banner's `guild_nameplates_by_id`
 * row has `guild_id = PERSONAL_SCOPE` and `owner_id` set: old code asks `hasGuildMember(1, caller)`, gets
 * false and refuses to let anyone wear it, while `INSTANCE_SCOPE` (0) would make it wearable by everyone.
 */
export const PERSONAL_SCOPE = 1n;
/** Default of the `max_personal_nameplates` limit: the banners each user may upload for themselves. */
export const MAX_PERSONAL_NAMEPLATES = 1;
/** The most personal slots any limit can give (the limit key's metadata `max`; slots are `0..CEILING-1`). */
export const PERSONAL_NAMEPLATES_CEILING = 10;
/** The per-process cache of personal banner rows read when member payloads are built. */
export const PERSONAL_NAMEPLATE_CACHE_TTL_MS = 10_000;
export const PERSONAL_NAMEPLATE_CACHE_MAX = 4_096;
/** A replaced banner's member updates are sent once more this long after the replace, beyond every cache. */
export const PERSONAL_NAMEPLATE_SETTLE_MS = 15_000;
/** A retired personal picture is deleted no sooner than this, and only if no row names it again by then. */
export const PERSONAL_NAMEPLATE_RETIRE_GRACE_MS = 120_000;
/** A personal job still in the ledger this long after it was queued is queued again by the cron. */
export const PERSONAL_JOB_RETRY_MS = 900_000;
/** The most entries the per-minute cron takes from each of its sets in one run. */
export const PERSONAL_CRON_BATCH = 100;
/** The bits of a guild's `nameplate_flags`. Bit 1 is reserved for #1494 ("banners from other communities"). */
export const NAMEPLATE_FLAGS = Object.freeze({
	HIDE_PERSONAL_NAMEPLATES: 1,
	HIDE_EXTERNAL_NAMEPLATES: 2,
} as const);
/** The bits a `PATCH /guilds/{g}` may set today; any other bit in a request is refused, stored ones are kept. */
export const NAMEPLATE_FLAGS_SUPPORTED = NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES;
/** How often a community may change its `nameplate_flags`: each flip re-sends every personal wearer. */
export const NAMEPLATE_FLAG_FLIPS: Readonly<{limit: number; windowMs: number}> = Object.freeze({
	limit: 4,
	windowMs: 600_000,
});
