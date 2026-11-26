// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	MAX_NAMEPLATE_BLOCKLIST,
	NAMEPLATE_NAME_MAX,
	NAMEPLATE_NAME_MIN,
} from '@fluxer/constants/src/CosmeticsConstants';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';
import {createBase64ImageType} from '@fluxer/schema/src/primitives/FileValidators';
import {createStringType, SnowflakeStringType, SnowflakeType} from '@fluxer/schema/src/primitives/SchemaPrimitives';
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
});

export type NameplateResponse = z.infer<typeof NameplateResponse>;

export const NameplateListResponse = z.array(NameplateResponse);

export type NameplateListResponse = z.infer<typeof NameplateListResponse>;

export const NameplateCreateRequest = z.object({
	name: NameplateNameType,
	image: createBase64ImageType().describe(
		'The banner image as a data URI or base64: PNG, JPEG, WebP, GIF or APNG, at least 320x64. It is stored as a 640x128 WebP',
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
