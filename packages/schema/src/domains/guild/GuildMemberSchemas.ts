// SPDX-License-Identifier: AGPL-3.0-or-later

import {PRESET_BANNER_CODE_PATTERN} from '@fluxer/constants/src/CosmeticsConstants';
import {GuildMemberProfileFlags, GuildMemberProfileFlagsDescriptions} from '@fluxer/constants/src/GuildConstants';
import {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';
import {
	createBitflagInt32Type,
	Int32Type,
	SnowflakeStringType,
	withFieldDescription,
} from '@fluxer/schema/src/primitives/SchemaPrimitives';
import {MentionReplyPreferencesSchema} from '@fluxer/schema/src/primitives/UserSettingsValidators';
import {z} from 'zod';

/**
 * What a member wears in this community (member cosmetics, spec 5.5). It never names the community a
 * banner comes from: the asset path carries only the banner id.
 */
export const MemberCosmeticsResponse = z.object({
	nameplate: z
		.object({
			id: SnowflakeStringType.describe('The ID of the worn banner'),
			asset: z
				.string()
				.describe(
					'The banner image hash; prefixed with a_ when animated. Still: {media}/nameplates/{id}/{hash without a_}.webp',
				),
			personal: z
				.literal(true)
				.optional()
				.describe("Present and true when the banner is the member's own personal banner; omitted otherwise"),
		})
		.nullable()
		.describe('The banner shown behind the member list row, or null'),
	name_font: z
		.object({
			id: SnowflakeStringType.describe('The ID of the instance font'),
			asset: z.string().describe('The font file hash: {media}/cosmetic-fonts/{id}/{hash}.{format}'),
			format: z.enum(['ttf', 'otf']).describe('The font file format'),
			family: z.string().describe('The font family name to select the font by'),
		})
		.nullable()
		.describe('The font of the member name in the member list, or null'),
	flag: z
		.string()
		.regex(/^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/)
		.optional()
		.describe(
			'The flag banner the member wears here: an upper-case ISO 3166-1 alpha-2 code, EU, UN, or an ISO 3166-2 subdivision code such as CA-QC, as stored. Clients draw the flag themselves, only for codes they have art for (otherwise they show the member as if no flag were worn). Present only when the member wears one, the community shows flag banners (nameplate_flags bit 2 clear) and flag banners are on for the member; otherwise absent. It never changes nameplate',
		),
	preset: z
		.string()
		.regex(PRESET_BANNER_CODE_PATTERN)
		.optional()
		.describe(
			'The built-in name banner the member wears here: a lower-case code such as ocean. Clients draw it themselves, only for codes they have a recipe for (otherwise they show the member as if no preset were worn). Present only when the member wears a listed one and member cosmetics and preset banners are both on for the member; otherwise absent. Never sent together with flag. It never changes nameplate',
		),
});

export type MemberCosmeticsResponse = z.infer<typeof MemberCosmeticsResponse>;

export const GuildMemberResponse = z.object({
	user: z.lazy(() => UserPartialResponse).describe('The user this guild member represents'),
	nick: z.string().nullish().describe('The nickname of the member in this guild'),
	avatar: z.string().nullish().describe('The hash of the member guild-specific avatar'),
	banner: z.string().nullish().describe('The hash of the member guild-specific banner'),
	accent_color: Int32Type.nullish().describe('The accent colour of the member guild profile as an integer'),
	roles: z.array(z.string()).max(250).describe('Array of role IDs the member has'),
	joined_at: z.iso.datetime().describe('ISO8601 timestamp of when the user joined the guild'),
	mute: z.boolean().describe('Whether the member is muted in voice channels'),
	deaf: z.boolean().describe('Whether the member is deafened in voice channels'),
	communication_disabled_until: z.iso
		.datetime()
		.nullish()
		.describe('ISO8601 timestamp until which the member is timed out'),
	profile_flags: createBitflagInt32Type(
		GuildMemberProfileFlags,
		GuildMemberProfileFlagsDescriptions,
		'Member profile flags',
		'GuildMemberProfileFlags',
	).nullish(),
	mention_flags: withFieldDescription(
		MentionReplyPreferencesSchema,
		'Per-guild reply mention preference override; NO_PREFERENCE means inherit the user-level mention_flags.',
	).nullish(),
	cosmetics: MemberCosmeticsResponse.optional().describe(
		'The banner and name font the member wears in this guild; omitted when neither is set',
	),
});

export type GuildMemberResponse = z.infer<typeof GuildMemberResponse>;

export const GuildBanResponse = z.object({
	user: z.lazy(() => UserPartialResponse).describe('The banned user'),
	reason: z.string().nullish().describe('The reason for the ban'),
	moderator_id: SnowflakeStringType.describe('The ID of the moderator who issued the ban'),
	banned_at: z.iso.datetime().describe('ISO8601 timestamp of when the ban was issued'),
	expires_at: z.iso.datetime().nullish().describe('ISO8601 timestamp of when the ban expires (null if permanent)'),
});

export type GuildBanResponse = z.infer<typeof GuildBanResponse>;

export interface GuildMemberData {
	readonly user: UserPartialResponse;
	readonly nick?: string | null;
	readonly avatar?: string | null;
	readonly banner?: string | null;
	readonly accent_color?: number | null;
	readonly roles: ReadonlyArray<string>;
	readonly joined_at: string;
	readonly mute?: boolean;
	readonly deaf?: boolean;
	readonly communication_disabled_until?: string | null;
	readonly profile_flags?: number | null;
	readonly mention_flags?: number | null;
}

export const GuildMemberListResponse = z.array(GuildMemberResponse);
export const GuildBanListResponse = z.array(GuildBanResponse);
