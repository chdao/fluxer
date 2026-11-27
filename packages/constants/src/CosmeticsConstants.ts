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
