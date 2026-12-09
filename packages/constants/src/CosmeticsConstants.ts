// SPDX-License-Identifier: AGPL-3.0-or-later

/** Default of the `max_guild_nameplates` limit. */
export const MAX_GUILD_NAMEPLATES = 20;
/** Default of the `nameplate_upload_max_size` limit, in bytes (8 MiB). */
export const NAMEPLATE_UPLOAD_MAX_SIZE = 8 * 1024 * 1024;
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
/** Largest normalised banner kept in storage, in bytes (5 MiB). */
export const NAMEPLATE_STORED_MAX_BYTES = 5_242_880;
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
/**
 * The bits of a guild's `nameplate_flags`. Bit 1 hides banners from other communities here (#1494, built with
 * charles/fluxer-native#1541); bit 2 hides flag banners (charles/fluxer-native#1528); bit 3 asks clients to hide other
 * communities' tags inside this community (community tags, charles/fluxer-native#1530: a setting clients enforce, the
 * server strips nothing); bit 4 keeps this community's own banners inside it: its members may not wear them in other
 * communities (#1541; clear, the default, lets them).
 */
export const NAMEPLATE_FLAGS = Object.freeze({
	HIDE_PERSONAL_NAMEPLATES: 1,
	HIDE_EXTERNAL_NAMEPLATES: 2,
	HIDE_FLAGS: 4,
	HIDE_OTHER_TAGS: 8,
	NO_WEAR_ELSEWHERE: 16,
} as const);
/** The bits a `PATCH /guilds/{g}` may set today; any other bit in a request is refused, stored ones are kept. */
export const NAMEPLATE_FLAGS_SUPPORTED =
	NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES |
	NAMEPLATE_FLAGS.HIDE_EXTERNAL_NAMEPLATES |
	NAMEPLATE_FLAGS.HIDE_FLAGS |
	NAMEPLATE_FLAGS.HIDE_OTHER_TAGS |
	NAMEPLATE_FLAGS.NO_WEAR_ELSEWHERE;
/** The values `nameplate_flags_mask` may take: every non-empty subset of `NAMEPLATE_FLAGS_SUPPORTED`, ascending. */
export const NAMEPLATE_FLAGS_MASKS: ReadonlyArray<number> = Object.freeze(
	Array.from({length: NAMEPLATE_FLAGS_SUPPORTED}, (_, index) => index + 1).filter(
		(mask) => (mask & ~NAMEPLATE_FLAGS_SUPPORTED) === 0,
	),
);
/**
 * How often a community may change its `nameplate_flags`: each flip re-sends every personal wearer (bit 0), every
 * flag wearer (bit 2) or every wearer of another community's banner (bit 1), or takes this community's banners off
 * where they are worn elsewhere (bit 4 set). One PATCH that changes several bits costs one.
 */
export const NAMEPLATE_FLAG_FLIPS: Readonly<{limit: number; windowMs: number}> = Object.freeze({
	limit: 4,
	windowMs: 600_000,
});

/**
 * Flag banners (charles/fluxer-native#1528): the country or region codes a member may wear as a flag banner. Not a
 * picture: the server stores and sends only the code, and clients draw and animate the flag. These are the 249
 * officially assigned ISO 3166-1 alpha-2 codes plus `EU` (European Union) and `UN` (United Nations), upper case and
 * sorted. Requests must send them upper case; anything else is refused.
 */
export const FLAG_BANNER_CODES = Object.freeze([
	'AD',
	'AE',
	'AF',
	'AG',
	'AI',
	'AL',
	'AM',
	'AO',
	'AQ',
	'AR',
	'AS',
	'AT',
	'AU',
	'AW',
	'AX',
	'AZ',
	'BA',
	'BB',
	'BD',
	'BE',
	'BF',
	'BG',
	'BH',
	'BI',
	'BJ',
	'BL',
	'BM',
	'BN',
	'BO',
	'BQ',
	'BR',
	'BS',
	'BT',
	'BV',
	'BW',
	'BY',
	'BZ',
	'CA',
	'CC',
	'CD',
	'CF',
	'CG',
	'CH',
	'CI',
	'CK',
	'CL',
	'CM',
	'CN',
	'CO',
	'CR',
	'CU',
	'CV',
	'CW',
	'CX',
	'CY',
	'CZ',
	'DE',
	'DJ',
	'DK',
	'DM',
	'DO',
	'DZ',
	'EC',
	'EE',
	'EG',
	'EH',
	'ER',
	'ES',
	'ET',
	'EU',
	'FI',
	'FJ',
	'FK',
	'FM',
	'FO',
	'FR',
	'GA',
	'GB',
	'GD',
	'GE',
	'GF',
	'GG',
	'GH',
	'GI',
	'GL',
	'GM',
	'GN',
	'GP',
	'GQ',
	'GR',
	'GS',
	'GT',
	'GU',
	'GW',
	'GY',
	'HK',
	'HM',
	'HN',
	'HR',
	'HT',
	'HU',
	'ID',
	'IE',
	'IL',
	'IM',
	'IN',
	'IO',
	'IQ',
	'IR',
	'IS',
	'IT',
	'JE',
	'JM',
	'JO',
	'JP',
	'KE',
	'KG',
	'KH',
	'KI',
	'KM',
	'KN',
	'KP',
	'KR',
	'KW',
	'KY',
	'KZ',
	'LA',
	'LB',
	'LC',
	'LI',
	'LK',
	'LR',
	'LS',
	'LT',
	'LU',
	'LV',
	'LY',
	'MA',
	'MC',
	'MD',
	'ME',
	'MF',
	'MG',
	'MH',
	'MK',
	'ML',
	'MM',
	'MN',
	'MO',
	'MP',
	'MQ',
	'MR',
	'MS',
	'MT',
	'MU',
	'MV',
	'MW',
	'MX',
	'MY',
	'MZ',
	'NA',
	'NC',
	'NE',
	'NF',
	'NG',
	'NI',
	'NL',
	'NO',
	'NP',
	'NR',
	'NU',
	'NZ',
	'OM',
	'PA',
	'PE',
	'PF',
	'PG',
	'PH',
	'PK',
	'PL',
	'PM',
	'PN',
	'PR',
	'PS',
	'PT',
	'PW',
	'PY',
	'QA',
	'RE',
	'RO',
	'RS',
	'RU',
	'RW',
	'SA',
	'SB',
	'SC',
	'SD',
	'SE',
	'SG',
	'SH',
	'SI',
	'SJ',
	'SK',
	'SL',
	'SM',
	'SN',
	'SO',
	'SR',
	'SS',
	'ST',
	'SV',
	'SX',
	'SY',
	'SZ',
	'TC',
	'TD',
	'TF',
	'TG',
	'TH',
	'TJ',
	'TK',
	'TL',
	'TM',
	'TN',
	'TO',
	'TR',
	'TT',
	'TV',
	'TW',
	'TZ',
	'UA',
	'UG',
	'UM',
	'UN',
	'US',
	'UY',
	'UZ',
	'VA',
	'VC',
	'VE',
	'VG',
	'VI',
	'VN',
	'VU',
	'WF',
	'WS',
	'YE',
	'YT',
	'ZA',
	'ZM',
	'ZW',
] as const);

/**
 * ISO 3166-2 subdivision codes a member may also wear as a flag banner (upper case, sorted). Clients draw only the
 * codes they have art for and show the member's banner without a flag for others, so adding a code is a change to
 * this list plus client art.
 */
export const FLAG_BANNER_SUBDIVISION_CODES = Object.freeze(['CA-QC', 'US-MD'] as const);

/** Every code a flag banner may hold: `FLAG_BANNER_CODES`, then `FLAG_BANNER_SUBDIVISION_CODES`. */
export const FLAG_BANNER_ALL_CODES = Object.freeze([...FLAG_BANNER_CODES, ...FLAG_BANNER_SUBDIVISION_CODES] as const);

export type FlagBannerCode = (typeof FLAG_BANNER_ALL_CODES)[number];

/** The shape of a flag banner code on the wire: alpha-2, or alpha-2, a hyphen and 1-3 upper-case letters or digits. */
export const FLAG_BANNER_CODE_PATTERN = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;

const FLAG_BANNER_CODE_SET: ReadonlySet<string> = new Set(FLAG_BANNER_ALL_CODES);

/**
 * Whether `value` is a flag banner code: exactly the shape of `FLAG_BANNER_CODE_PATTERN` and a member of one of the
 * two lists. The one check every request, stored row and payload goes through.
 */
export function isFlagBannerCode(value: unknown): value is FlagBannerCode {
	return typeof value === 'string' && FLAG_BANNER_CODE_PATTERN.test(value) && FLAG_BANNER_CODE_SET.has(value);
}

/**
 * Preset name banners: the built-in banners a member may wear. Not a picture: the server stores and sends only the
 * code, and every client draws the banner from a recipe it ships. In the order clients show them; a code is never
 * renamed or reused, and adding one is a change to this list plus client art.
 */
export const PRESET_BANNER_CODES = Object.freeze([
	'borealis',
	'sunset',
	'ocean',
	'ember',
	'forest',
	'dusk',
	'grape',
	'carbon',
	'blueprint',
	'halftone',
	'awning',
	'starfield',
	'topo',
	'synthwave',
	'graphite',
	'crimson',
	'cobalt',
	'emerald',
	'gold',
	'pearl',
] as const);

/**
 * Personal preset banners: built-in banners like the others, drawn by every client wherever they are worn, but worn
 * only by the users the instance assigns each code to (`FLUXER_PERSONAL_PRESETS`, server config). Anyone else's
 * save is refused exactly like a code that does not exist. Not in `PRESET_BANNER_CODES`, whose list and order stay
 * the shared pickers'; a code is never renamed or reused, and never one of `PRESET_BANNER_CODES`.
 */
export const PERSONAL_PRESET_BANNER_CODES = Object.freeze(['spacecity'] as const);

type SharedPresetBannerCode = (typeof PRESET_BANNER_CODES)[number];
export type PersonalPresetBannerCode = (typeof PERSONAL_PRESET_BANNER_CODES)[number];
/** Any preset banner code a member row may hold: a shared one or a personal one. */
export type PresetBannerCode = SharedPresetBannerCode | PersonalPresetBannerCode;

/** Every preset banner code: `PRESET_BANNER_CODES`, then `PERSONAL_PRESET_BANNER_CODES`. */
export const ALL_PRESET_BANNER_CODES: ReadonlyArray<PresetBannerCode> = Object.freeze([
	...PRESET_BANNER_CODES,
	...PERSONAL_PRESET_BANNER_CODES,
]);

/** The shape of a preset banner code on the wire: 2 to 16 characters, lower case, so never a flag code's shape. */
export const PRESET_BANNER_CODE_PATTERN = /^[a-z][a-z0-9_]{1,15}$/;

const PRESET_BANNER_CODE_SET: ReadonlySet<string> = new Set(ALL_PRESET_BANNER_CODES);
const PERSONAL_PRESET_BANNER_CODE_SET: ReadonlySet<string> = new Set(PERSONAL_PRESET_BANNER_CODES);

/**
 * Whether `value` is a preset banner code: exactly the shape of `PRESET_BANNER_CODE_PATTERN` and a member of
 * `PRESET_BANNER_CODES` or `PERSONAL_PRESET_BANNER_CODES`. The one check every request, stored row and payload goes
 * through (who may wear a personal code is the server's own check, not this one).
 */
export function isPresetBannerCode(value: unknown): value is PresetBannerCode {
	return typeof value === 'string' && PRESET_BANNER_CODE_PATTERN.test(value) && PRESET_BANNER_CODE_SET.has(value);
}

/** Whether `value` is one of `PERSONAL_PRESET_BANNER_CODES`. */
export function isPersonalPresetBannerCode(value: unknown): value is PersonalPresetBannerCode {
	return typeof value === 'string' && PERSONAL_PRESET_BANNER_CODE_SET.has(value);
}
