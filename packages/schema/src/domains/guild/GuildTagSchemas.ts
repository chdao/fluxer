// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Community tags (charles/fluxer-native#1530): a community's short tag and badge, which its members may wear after
 * their name. Wire contract: `packages/constants/fixtures/guild_tags/README.md`.
 */

import {GUILD_TAG_TEXT_MAX_INPUT_LENGTH} from '@fluxer/constants/src/GuildTagConstants';
import {SnowflakeStringType, SnowflakeType} from '@fluxer/schema/src/primitives/SchemaPrimitives';
import {z} from 'zod';

export const GuildTagBadgeResponse = z
	.object({
		emoji_id: SnowflakeStringType.optional().describe(
			"The custom emoji's ID, when the badge is one of the community's own custom emoji",
		),
		emoji_name: z
			.string()
			.optional()
			.describe("The custom emoji's name, or the Unicode emoji itself when there is no emoji_id"),
		animated: z.boolean().optional().describe('Whether the custom emoji is animated (clients show it still)'),
	})
	.describe('A tag badge: one of the community’s custom emoji (emoji_id), or a Unicode emoji (emoji_name alone)');

export type GuildTagBadgeResponse = z.infer<typeof GuildTagBadgeResponse>;

export const GuildTagResponse = z
	.object({
		text: z.string().describe('The tag text: 1 to 4 letters or digits of any script, NFKC-normalised, case kept'),
		badge: GuildTagBadgeResponse.nullable().describe('The badge shown before the text, or null'),
		invite_code: z
			.string()
			.optional()
			.describe('A non-expiring invite of the community offered on the tag card; absent when none is set'),
	})
	.describe("A community's tag");

export type GuildTagResponse = z.infer<typeof GuildTagResponse>;

export const UserGuildTagResponse = z
	.object({
		guild_id: SnowflakeStringType.describe('The community whose tag the user wears'),
		text: z.string().describe("The community's current tag text"),
		badge: GuildTagBadgeResponse.nullable().describe("The community's current tag badge, or null"),
	})
	.describe("The community tag a user wears, resolved from the community's current tag");

export type UserGuildTagResponse = z.infer<typeof UserGuildTagResponse>;

export const GuildTagBadgeRequest = z
	.object({
		emoji_id: SnowflakeType.optional().describe('One of this community’s custom emoji'),
		emoji_name: z.string().min(1).max(32).optional().describe('A single Unicode emoji'),
	})
	.describe('Exactly one of emoji_id and emoji_name');

export type GuildTagBadgeRequest = z.infer<typeof GuildTagBadgeRequest>;

export const GuildTagSetRequest = z
	.object({
		text: z
			.string()
			.max(GUILD_TAG_TEXT_MAX_INPUT_LENGTH)
			.describe(
				'The tag text: after NFKC normalisation, 1 to 4 graphemes, each a letter or digit of any script (with its marks); no spaces, punctuation, symbols, emoji, or invisible or format characters. Case is kept',
			),
		badge: GuildTagBadgeRequest.nullish().describe('The badge, or null (or absent) for none'),
		invite_code: z
			.string()
			.min(1)
			.max(64)
			.nullish()
			.describe('An invite of this community that never expires and has no use limit, or null (or absent) for none'),
	})
	.describe("Sets the community's whole tag");

export type GuildTagSetRequest = z.infer<typeof GuildTagSetRequest>;

export const GuildTagWearRequest = z
	.object({
		guild_id: SnowflakeType.nullable().describe('The community whose tag to wear, or null to wear none'),
	})
	.describe('Chooses the community tag the current user wears');

export type GuildTagWearRequest = z.infer<typeof GuildTagWearRequest>;

export const GuildTagWearResponse = z
	.object({
		tag: UserGuildTagResponse.nullable().describe('The tag the current user wears now, or null'),
	})
	.describe('The community tag the current user wears');

export type GuildTagWearResponse = z.infer<typeof GuildTagWearResponse>;

export const GuildTagCardResponse = z
	.object({
		guild_id: SnowflakeStringType.describe('The community'),
		name: z.string().describe("The community's name"),
		icon: z.string().nullable().describe("The community's icon hash, or null"),
		tag: GuildTagResponse.omit({invite_code: true}).describe("The community's tag"),
		invite_code: z.string().optional().describe('The invite the community offers on its tag card, when set'),
	})
	.describe('What any logged-in user may see of a community that has a tag');

export type GuildTagCardResponse = z.infer<typeof GuildTagCardResponse>;

export const GuildTagUpdateEvent = z
	.object({
		guild_id: SnowflakeStringType.describe('The community'),
		tag: GuildTagResponse.omit({invite_code: true})
			.nullable()
			.describe('Its tag now, or null when removed; apply it to every user you hold wearing this community’s tag'),
	})
	.describe('GUILD_TAG_UPDATE');

export type GuildTagUpdateEvent = z.infer<typeof GuildTagUpdateEvent>;
