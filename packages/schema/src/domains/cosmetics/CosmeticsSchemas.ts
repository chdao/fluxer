// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	FONT_MAX_BYTES,
	MAX_NAMEPLATE_BLOCKLIST,
	NAMEPLATE_NAME_MAX,
	NAMEPLATE_NAME_MIN,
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
});

export type MemberCosmeticsUpdateRequest = z.infer<typeof MemberCosmeticsUpdateRequest>;

/** `DELETE /guilds/{g}/members/{u}/cosmetics`: the parts a moderator takes off; an empty body takes off both. */
export const MemberCosmeticsResetRequest = z.object({
	nameplate: z.literal(true).optional().describe('Remove the member banner in this guild'),
	name_font: z.literal(true).optional().describe('Remove the member name font in this guild'),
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
