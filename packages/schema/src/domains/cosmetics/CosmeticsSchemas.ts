// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	FLAG_BANNER_ALL_CODES,
	FONT_MAX_BYTES,
	MAX_NAMEPLATE_BLOCKLIST,
	NAMEPLATE_NAME_MAX,
	NAMEPLATE_NAME_MIN,
	PERSONAL_NAMEPLATES_CEILING,
	PERSONAL_PRESET_BANNER_CODES,
	type PersonalPresetBannerCode,
	PRESET_BANNER_CODES,
} from '@fluxer/constants/src/CosmeticsConstants';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';
import {
	base64LengthForBytes,
	createBase64ImageType,
	createBase64StringType,
} from '@fluxer/schema/src/primitives/FileValidators';
import {createStringType, SnowflakeStringType, SnowflakeType} from '@fluxer/schema/src/primitives/SchemaPrimitives';
import {URLType} from '@fluxer/schema/src/primitives/UrlValidators';
import {z} from 'zod';

const NameplateNameType = createStringType(NAMEPLATE_NAME_MIN, NAMEPLATE_NAME_MAX).describe(
	`The name of the banner (${NAMEPLATE_NAME_MIN}-${NAMEPLATE_NAME_MAX} characters)`,
);

/**
 * A name banner (spec 5.4). `guild_id` is the owning community, or null for an instance banner; it is only
 * ever sent to that community's members and to admins. `user` and `worn_by` appear in community lists.
 */
export const NameplateResponse = z.object({
	id: SnowflakeStringType.describe('The ID of the banner'),
	guild_id: SnowflakeStringType.nullable().describe(
		'The community that owns the banner, or null for an instance banner',
	),
	name: z.string().describe('The name of the banner'),
	asset: z
		.string()
		.describe(
			'The banner image hash; prefixed with a_ when animated. Still: {media}/nameplates/{id}/{hash without a_}.webp',
		),
	animated: z.boolean().describe('Whether the banner is animated'),
	user: z
		.lazy(() => UserPartialResponse)
		.optional()
		.describe('The user who uploaded the banner'),
	worn_by: z.number().int().min(0).optional().describe('How many memberships currently wear the banner'),
	available: z
		.boolean()
		.optional()
		.describe(
			'Admin lists only: false for a banner whose deletion has not finished (its clearing job is still running or gave up). Deleting it again retries the deletion',
		),
});

export type NameplateResponse = z.infer<typeof NameplateResponse>;

export const NameplateListResponse = z.array(NameplateResponse);

export type NameplateListResponse = z.infer<typeof NameplateListResponse>;

export const NameplateCreateRequest = z.object({
	name: NameplateNameType,
	image: createBase64ImageType().describe(
		'The banner image as a data URI or base64: PNG, JPEG, WebP, GIF or a still APNG, at least 320x64 (an animated APNG is refused: animate with GIF or WebP). It is stored as a 640x128 WebP',
	),
});

export type NameplateCreateRequest = z.infer<typeof NameplateCreateRequest>;

/** Only the name changes: a banner's image is immutable, so an `image` key is refused. */
export const NameplateUpdateRequest = z.strictObject({
	name: NameplateNameType,
});

export type NameplateUpdateRequest = z.infer<typeof NameplateUpdateRequest>;

export const GuildIdNameplateIdParam = GuildIdParam.extend({
	nameplate_id: SnowflakeType.describe('The ID of the banner'),
});

export type GuildIdNameplateIdParam = z.infer<typeof GuildIdNameplateIdParam>;

/** The `GUILD_NAMEPLATES_UPDATE` gateway event: the community's full banner list after a change. */
export const GuildNameplatesUpdateEvent = z.object({
	guild_id: SnowflakeStringType.describe('The community whose banners changed'),
	nameplates: NameplateListResponse.describe('Every banner of the community'),
});

export type GuildNameplatesUpdateEvent = z.infer<typeof GuildNameplatesUpdateEvent>;

/**
 * A flag banner (charles/fluxer-native#1528): an upper-case ISO 3166-1 alpha-2 code, EU or UN, or one of the listed
 * ISO 3166-2 subdivision codes (CA-QC, US-MD). Lower case, other shapes and unlisted codes are refused
 * (`INVALID_FORM_BODY` on the field). The enum is `FLAG_BANNER_ALL_CODES`, the list `isFlagBannerCode` checks.
 */
export const FlagBannerCodeType = z
	.enum(FLAG_BANNER_ALL_CODES)
	.describe(
		'An upper-case ISO 3166-1 alpha-2 country or region code (officially assigned), EU or UN, or a listed ISO 3166-2 subdivision code (CA-QC, US-MD). Clients draw only the codes they have art for',
	);

/**
 * A preset name banner: one of the lower-case codes of `PRESET_BANNER_CODES` or `PERSONAL_PRESET_BANNER_CODES`, a
 * built-in banner every client draws from a recipe it ships. Other text and unlisted codes are refused
 * (`INVALID_FORM_BODY` on the field). The enum is both lists, the codes `isPresetBannerCode` accepts. A request may
 * name a personal code only when the requester owns it (`memberCosmeticsUpdateRequestFor`).
 */
export const PresetBannerCodeType = z
	.enum([...PRESET_BANNER_CODES, ...PERSONAL_PRESET_BANNER_CODES] as const)
	.describe(
		'A built-in name banner: one of the listed lower-case codes (borealis, sunset, ocean, ...), which clients draw themselves. Clients draw only the codes they have a recipe for. Personal codes (spacecity) are worn only by the users the instance assigns them to',
	);

const PRESET_UPDATE_DESCRIPTION =
	'A built-in name banner that clients draw themselves. It never changes which name banner is reported (nameplate). A member wears at most one of flag and preset: setting one takes the other off, and a request may not set both. A personal code is accepted only from a user it is assigned to (personal_presets). null removes it, omit to keep it';

/**
 * `PUT /guilds/{g}/members/@me/cosmetics` and "set everywhere": an omitted field is unchanged, null takes the
 * item off.
 */
export const MemberCosmeticsUpdateRequest = z.object({
	nameplate_id: SnowflakeType.nullable()
		.optional()
		.describe('The banner to wear (an instance banner or a community banner), null to remove it, omit to keep it'),
	name_font_id: SnowflakeType.nullable()
		.optional()
		.describe('The instance font for the name, null to remove it, omit to keep it'),
	personal_nameplate_id: SnowflakeType.nullable()
		.optional()
		.describe(
			'One of your own personal banners to show where the community displays them (nameplate_id is then the banner shown where it does not), null to remove it, omit to keep it',
		),
	flag: FlagBannerCodeType.nullable()
		.optional()
		.describe(
			'A flag banner: an upper-case ISO 3166-1 alpha-2 code, EU, UN, or a listed ISO 3166-2 subdivision code such as CA-QC, that clients draw themselves. It never changes which name banner is shown. null removes it, omit to keep it',
		),
	preset: PresetBannerCodeType.nullable().optional().describe(PRESET_UPDATE_DESCRIPTION),
});

export type MemberCosmeticsUpdateRequest = z.infer<typeof MemberCosmeticsUpdateRequest>;

const updateRequestsByOwnedCodes = new Map<string, typeof MemberCosmeticsUpdateRequest>();

/**
 * `MemberCosmeticsUpdateRequest` as one requester may send it: `preset` takes the shared codes and, of the personal
 * codes, only `owned` (the requester's own). Any other personal code fails exactly as text that is no code at all
 * does (`INVALID_FORM_BODY` on `preset`), so a request cannot tell a personal code from a non-code. With nothing
 * owned it is the shared list alone.
 */
export function memberCosmeticsUpdateRequestFor(
	owned: ReadonlyArray<PersonalPresetBannerCode>,
): typeof MemberCosmeticsUpdateRequest {
	const codes = PERSONAL_PRESET_BANNER_CODES.filter((code) => owned.includes(code));
	const key = codes.join(',');
	let schema = updateRequestsByOwnedCodes.get(key);
	if (!schema) {
		const preset = z
			.enum([...PRESET_BANNER_CODES, ...codes] as [string, ...Array<string>])
			.nullable()
			.optional()
			.describe(PRESET_UPDATE_DESCRIPTION);
		schema = MemberCosmeticsUpdateRequest.extend({preset}) as unknown as typeof MemberCosmeticsUpdateRequest;
		updateRequestsByOwnedCodes.set(key, schema);
	}
	return schema;
}

/** `DELETE /guilds/{g}/members/{u}/cosmetics`: the parts a moderator takes off; an empty body takes off all of them. */
export const MemberCosmeticsResetRequest = z.object({
	nameplate: z.literal(true).optional().describe('Remove the member banner in this guild'),
	name_font: z.literal(true).optional().describe('Remove the member name font in this guild'),
	personal_nameplate: z
		.literal(true)
		.optional()
		.describe("Stop showing the member's personal banner in this guild (the banner itself is kept)"),
	flag: z.literal(true).optional().describe("Remove the member's flag banner in this guild"),
});

export type MemberCosmeticsResetRequest = z.infer<typeof MemberCosmeticsResetRequest>;

/** `GET`/`PUT /guilds/{g}/nameplate-blocklist`: the banners from other communities this community refuses. */
export const NameplateBlocklistRequest = z.object({
	nameplate_ids: z
		.array(SnowflakeType)
		.max(MAX_NAMEPLATE_BLOCKLIST)
		.describe(`The banner IDs this community refuses (at most ${MAX_NAMEPLATE_BLOCKLIST}); replaces the whole list`),
});

export type NameplateBlocklistRequest = z.infer<typeof NameplateBlocklistRequest>;

export const NameplateBlocklistResponse = z.object({
	nameplate_ids: z.array(SnowflakeStringType).describe('The banner IDs this community refuses, in ascending order'),
});

export type NameplateBlocklistResponse = z.infer<typeof NameplateBlocklistResponse>;

/** `PUT /users/@me/cosmetics/everywhere`: answered at once; a worker job writes each membership. */
export const CosmeticsEverywhereResponse = z.object({
	guild_count: z.number().int().min(0).describe('How many of your communities the choice will be applied to'),
	skipped_count: z
		.number()
		.int()
		.min(0)
		.describe('How many of your communities were skipped because they block the chosen banner'),
	hidden_count: z
		.number()
		.int()
		.min(0)
		.describe(
			'How many of the written communities do not display the chosen banner: with a personal banner, those that hide personal banners (they show your community or instance banner choice instead); otherwise, with a banner of another community, those that hide banners of other communities',
		),
});

export type CosmeticsEverywhereResponse = z.infer<typeof CosmeticsEverywhereResponse>;

const FONT_DISPLAY_NAME_MAX = 64;
const FONT_LICENCE_MAX = 64;
const FONT_ATTRIBUTION_MAX = 256;
const FONT_LICENCE_URL_MAX = 2048;

/** An instance name font (spec 5.4): the file is at `{media}/cosmetic-fonts/{id}/{asset}.{format}`. */
export const CosmeticFontResponse = z.object({
	id: SnowflakeStringType.describe('The ID of the font'),
	display_name: z.string().describe('The name shown in the font picker'),
	family: z.string().describe('The family name read from the font file, which clients register it under'),
	asset: z.string().describe('The font file hash. File: {media}/cosmetic-fonts/{id}/{asset}.{format}'),
	format: z.enum(['ttf', 'otf']).describe('ttf (TrueType outlines) or otf (CFF outlines)'),
	licence: z.string().describe('The licence, as an SPDX identifier such as OFL-1.1'),
	licence_url: z.string().describe('Where the licence text is'),
	attribution: z.string().describe('Who made the font'),
});

export type CosmeticFontResponse = z.infer<typeof CosmeticFontResponse>;

/** What admins see of a font: also whether members can choose it. */
export const AdminCosmeticFontResponse = CosmeticFontResponse.extend({
	available: z.boolean().describe('Whether members can wear the font; a disabled font is hidden from everyone'),
});

export type AdminCosmeticFontResponse = z.infer<typeof AdminCosmeticFontResponse>;

export const AdminCosmeticFontListResponse = z.array(AdminCosmeticFontResponse);

export type AdminCosmeticFontListResponse = z.infer<typeof AdminCosmeticFontListResponse>;

const PERSONAL_PRESETS_DESCRIPTION =
	"The personal preset codes you may wear (built-in banners assigned to you by the instance), empty when none; never anyone else's. Absent only from servers without personal presets";

/** `GET /cosmetics/catalogue`: the instance banners and fonts, and the community limits. */
export const CosmeticsCatalogueResponse = z.object({
	nameplates: NameplateListResponse.describe('The instance banners (guild_id null, no worn_by)'),
	fonts: z.array(CosmeticFontResponse).describe('The instance name fonts'),
	limits: z
		.object({
			max_guild_nameplates: z.number().int().min(0).describe('How many banners a community may own'),
			upload_max_bytes: z.number().int().min(0).describe('The largest banner upload, in bytes, before conversion'),
		})
		.describe('The default community banner limits'),
	personal_presets: z.array(PresetBannerCodeType).optional().describe(PERSONAL_PRESETS_DESCRIPTION),
});

export type CosmeticsCatalogueResponse = z.infer<typeof CosmeticsCatalogueResponse>;

/**
 * `POST /admin/cosmetics/fonts`. The licence fields are required: a missing or blank one is refused with
 * FONT_LICENCE_REQUIRED (so they are optional in the schema and checked by the service).
 */
export const CosmeticFontCreateRequest = z.object({
	display_name: createStringType(1, FONT_DISPLAY_NAME_MAX).describe('The name shown in the font picker'),
	file: createBase64StringType(1, base64LengthForBytes(2 * FONT_MAX_BYTES)).describe(
		'The font file as a data URI or base64: a static TrueType (.ttf) or CFF OpenType (.otf) file of at most 1 MiB. WOFF, WOFF2, collections, variable, colour and bitmap fonts are refused',
	),
	licence: createStringType(0, FONT_LICENCE_MAX)
		.optional()
		.describe('Required. The licence, as an SPDX identifier such as OFL-1.1'),
	licence_url: createStringType(0, FONT_LICENCE_URL_MAX).optional().describe('Required. An http(s) URL of the licence'),
	attribution: createStringType(0, FONT_ATTRIBUTION_MAX).optional().describe('Required. Who made the font'),
});

export type CosmeticFontCreateRequest = z.infer<typeof CosmeticFontCreateRequest>;

/** `PATCH /admin/cosmetics/fonts/{id}`: metadata only; the file, family and format never change. */
export const CosmeticFontUpdateRequest = z.strictObject({
	display_name: createStringType(1, FONT_DISPLAY_NAME_MAX).optional().describe('The name shown in the font picker'),
	licence: createStringType(1, FONT_LICENCE_MAX).optional().describe('The licence, as an SPDX identifier'),
	licence_url: URLType.optional().describe('An http(s) URL of the licence'),
	attribution: createStringType(1, FONT_ATTRIBUTION_MAX).optional().describe('Who made the font'),
	available: z.boolean().optional().describe('false hides the font from pickers and from every member wearing it'),
});

export type CosmeticFontUpdateRequest = z.infer<typeof CosmeticFontUpdateRequest>;

export const NameplateIdParam = z.object({
	nameplate_id: SnowflakeType.describe('The ID of the banner'),
});

export type NameplateIdParam = z.infer<typeof NameplateIdParam>;

export const CosmeticFontIdParam = z.object({
	font_id: SnowflakeType.describe('The ID of the font'),
});

export type CosmeticFontIdParam = z.infer<typeof CosmeticFontIdParam>;

/**
 * `/users/@me/nameplates/{slot}`: the caller's own slot (0, 1, ...), never a banner id, so an access log line
 * cannot pair the caller with a banner every viewer sees.
 */
export const PersonalNameplateSlotParam = z.object({
	slot: z
		.string()
		.regex(/^(0|[1-9][0-9]?)$/)
		.pipe(
			z.coerce
				.number<string>()
				.int()
				.min(0)
				.max(PERSONAL_NAMEPLATES_CEILING - 1),
		)
		.describe(`Your personal banner slot (0-${PERSONAL_NAMEPLATES_CEILING - 1}), in decimal without leading zeros`),
});

export type PersonalNameplateSlotParam = z.infer<typeof PersonalNameplateSlotParam>;

/** `POST /users/@me/nameplates` and `PUT /users/@me/nameplates/{slot}`. */
export const PersonalNameplateUploadRequest = z.object({
	image: createBase64ImageType().describe(
		'The banner image as a data URI or base64: PNG, JPEG, WebP, GIF or a still APNG, at least 320x64 (an animated APNG is refused: animate with GIF or WebP). It is stored as a 640x128 WebP',
	),
});

export type PersonalNameplateUploadRequest = z.infer<typeof PersonalNameplateUploadRequest>;

/** One of the caller's own personal banners. Empty slots are left out of lists. */
export const PersonalNameplateResponse = z.object({
	id: SnowflakeStringType.describe('The ID of the banner; it stays the same when the picture is replaced'),
	asset: z
		.string()
		.describe(
			'The banner image hash; prefixed with a_ when animated. Still: {media}/nameplates/{id}/{hash without a_}.webp',
		),
	animated: z.boolean().describe('Whether the banner is animated'),
	slot: z.number().int().min(0).describe('The slot the banner is in, used in the replace and delete paths'),
	worn_in_count: z.number().int().min(0).describe('How many of your communities you wear the banner in'),
});

export type PersonalNameplateResponse = z.infer<typeof PersonalNameplateResponse>;

/** `GET /users/@me/nameplates`. */
export const PersonalNameplateListResponse = z.object({
	nameplates: z.array(PersonalNameplateResponse).describe('Your personal banners, in slot order'),
	limits: z
		.object({
			max_personal_nameplates: z
				.number()
				.int()
				.min(0)
				.describe('How many personal banners you may have; 0 when you may not upload or show one'),
			upload_max_bytes: z.number().int().min(0).describe('The largest banner upload, in bytes, before conversion'),
		})
		.describe('Your personal banner limits'),
});

export type PersonalNameplateListResponse = z.infer<typeof PersonalNameplateListResponse>;

/** `GET /guilds/{g}/members/@me/cosmetics`: your choices in this community, for the picker. */
export const MyGuildCosmeticsResponse = z.object({
	nameplate_id: SnowflakeStringType.nullable().describe(
		'The community or instance banner you chose here (shown where personal banners are not), or null',
	),
	personal_nameplate_id: SnowflakeStringType.nullable().describe('The personal banner you chose here, or null'),
	name_font_id: SnowflakeStringType.nullable().describe('The name font you chose here, or null'),
	personal_displayed: z
		.boolean()
		.describe(
			'Whether a personal banner is displayed here: the community displays them (HIDE_PERSONAL_NAMEPLATES clear) and, when you chose one, it passes the display checks (not blocked here, within your limit, available)',
		),
	flag: FlagBannerCodeType.nullable()
		.optional()
		.describe('The flag banner you chose here, or null. Absent only from servers without flag banners'),
	flag_displayed: z
		.boolean()
		.optional()
		.describe(
			'Whether a flag banner is displayed here: the community displays them (HIDE_FLAGS clear) and member cosmetics and flag banners are both on for you. Absent only from servers without flag banners',
		),
	preset: PresetBannerCodeType.nullable()
		.optional()
		.describe('The built-in name banner you chose here, or null. Absent only from servers without preset banners'),
	preset_displayed: z
		.boolean()
		.optional()
		.describe(
			'Whether a built-in name banner is displayed here: member cosmetics and preset banners are both on for you. Absent only from servers without preset banners',
		),
	personal_presets: z.array(PresetBannerCodeType).optional().describe(PERSONAL_PRESETS_DESCRIPTION),
});

export type MyGuildCosmeticsResponse = z.infer<typeof MyGuildCosmeticsResponse>;

/** The name banner stills backfill (admin): what it has done so far. */
export const AdminNameplateStillsBackfillProgress = z
	.object({
		state: z
			.enum(['idle', 'running', 'done', 'failed'])
			.describe(
				'idle (never run), running (a job is working through the banners), done, or failed (its job gave up; trigger it again)',
			),
		total: z.number().int().describe('Animated banners looked at so far: done + skipped + failed'),
		done: z.number().int().describe('Stills written'),
		skipped: z
			.number()
			.int()
			.describe('Banners that had a still already, or were no longer available (deleted, being deleted, replaced)'),
		failed: z
			.number()
			.int()
			.describe('Banners whose still could not be written; their still is still cut from the animation'),
		started_at: z.string().nullable().describe('When the current or last run started, as an ISO 8601 time'),
		updated_at: z.string().nullable().describe('When the run last moved, as an ISO 8601 time'),
		finished_at: z.string().nullable().describe('When the last run finished, as an ISO 8601 time'),
	})
	.describe('The progress of the name banner stills backfill');

export type AdminNameplateStillsBackfillProgress = z.infer<typeof AdminNameplateStillsBackfillProgress>;

export const AdminNameplateStillsBackfillTriggerResponse = z
	.object({
		accepted: z
			.boolean()
			.describe('True when a run was started (or a stopped one resumed); false when one is already running'),
		progress: AdminNameplateStillsBackfillProgress,
	})
	.describe('The answer to a stills backfill trigger');

export type AdminNameplateStillsBackfillTriggerResponse = z.infer<typeof AdminNameplateStillsBackfillTriggerResponse>;
