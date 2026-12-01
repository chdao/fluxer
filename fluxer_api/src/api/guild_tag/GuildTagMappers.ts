// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';
import {stripGuildIconForFeatures} from '@app/api/infrastructure/AssetEntitlementUtils';
import type {GuildTagRecord} from '@app/api/models/Guild';
import type {
	GuildTagBadgeResponse,
	GuildTagCardResponse,
	GuildTagResponse,
	UserGuildTagResponse,
} from '@fluxer/schema/src/domains/guild/GuildTagSchemas';

/** The wire badge of a stored tag: a custom emoji (by id, with its name and animation), a Unicode emoji, or none. */
export function mapGuildTagBadge(tag: GuildTagRecord): GuildTagBadgeResponse | null {
	if (tag.badgeEmojiId !== null) {
		return {
			emoji_id: tag.badgeEmojiId.toString(),
			...(tag.badgeEmojiName ? {emoji_name: tag.badgeEmojiName} : {}),
			animated: tag.badgeAnimated,
		};
	}
	return tag.badgeEmojiName ? {emoji_name: tag.badgeEmojiName} : null;
}

/** The guild object's `tag` (members only): text, badge and, when set, the invite code. */
export function mapGuildTagToResponse(tag: GuildTagRecord | null): GuildTagResponse | null {
	if (!tag) return null;
	return {
		text: tag.text,
		badge: mapGuildTagBadge(tag),
		...(tag.inviteCode ? {invite_code: tag.inviteCode} : {}),
	};
}

export function mapUserGuildTag(guildId: GuildID, tag: GuildTagRecord): UserGuildTagResponse {
	return {guild_id: guildId.toString(), text: tag.text, badge: mapGuildTagBadge(tag)};
}

/** The tag card: what any logged-in user sees of a community with a tag. The icon follows the guild object's rule. */
export function mapGuildTagCard(
	guild: {id: GuildID; name: string; iconHash: string | null; features: ReadonlySet<string>},
	tag: GuildTagRecord,
): GuildTagCardResponse {
	return {
		guild_id: guild.id.toString(),
		name: guild.name,
		icon: stripGuildIconForFeatures(guild.iconHash, guild.features),
		tag: {text: tag.text, badge: mapGuildTagBadge(tag)},
		...(tag.inviteCode ? {invite_code: tag.inviteCode} : {}),
	};
}
