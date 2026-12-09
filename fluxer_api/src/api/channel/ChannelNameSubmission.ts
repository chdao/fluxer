// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';
import type {GuildEmoji} from '@app/api/models/GuildEmoji';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {hasChannelNamePlainEmoji, resolveSubmittedChannelName} from '@fluxer/schema/src/primitives/ChannelNameEmoji';

export const CHANNEL_NAME_MAX_LENGTH = 100;

export interface GuildEmojiSource {
	listEmojis(guildId: GuildID): Promise<Array<GuildEmoji>>;
}

/**
 * Turns `:name:` in a submitted channel name into custom emoji tokens (see
 * `resolveSubmittedChannelName`): by the channel's current name first, then by the guild's custom
 * emoji of exactly that name (lowest id when several share it). Clients that show channel names as
 * plain text thus keep their emoji when they save. If the tokens push the name past `maxLength`,
 * the usual length validation error is thrown rather than cutting anything.
 */
export async function resolveSubmittedChannelNameEmoji(params: {
	name: string;
	currentName: string | null | undefined;
	guildId?: GuildID | null;
	/** The guild's custom emoji; without it only the current name's tokens are used. */
	emojiSource?: GuildEmojiSource;
	maxLength?: number;
}): Promise<string> {
	const {name, currentName, guildId, emojiSource} = params;
	if (!hasChannelNamePlainEmoji(name)) return name;
	const guildEmojis = (emojiSource && guildId ? await emojiSource.listEmojis(guildId) : []).map((emoji) => ({
		id: emoji.id,
		name: emoji.name,
		animated: emoji.isAnimated,
	}));
	const resolved = resolveSubmittedChannelName(name, {currentName, guildEmojis});
	const maxLength = params.maxLength ?? CHANNEL_NAME_MAX_LENGTH;
	if (resolved.length > maxLength) {
		throw InputValidationError.fromCode('name', ValidationErrorCodes.STRING_LENGTH_INVALID, {min: 1, max: maxLength});
	}
	return resolved;
}
