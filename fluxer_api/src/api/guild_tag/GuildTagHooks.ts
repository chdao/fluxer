// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where the rest of the API tells community tags (charles/fluxer-native#1530) that something they depend on is gone.
 * Each hook is cheap when tags are not involved (at most one key read), never throws, and never logs a user together
 * with a community. The services are imported when first needed: the repositories that call these are loaded by the
 * service singletons themselves.
 */

import type {EmojiID, GuildID, UserID} from '@app/api/BrandedTypes';
import {GuildTagRepository} from '@app/api/guild_tag/GuildTagRepository';
import {Logger} from '@app/api/Logger';

const tags = new GuildTagRepository();

/** A membership was deleted (leave, kick, ban, account deletion). */
export async function onGuildTagMemberRemoved(guildId: GuildID, userId: UserID): Promise<void> {
	const {enqueueGuildTagClearForRemovedMember} = await import('@app/api/guild_tag/GuildTagService');
	await enqueueGuildTagClearForRemovedMember(tags, guildId, userId);
}

/**
 * A community is being deleted: when it has a tag, its removal walk is recorded on the ledger and queued, so every
 * wearer's choice is cleared (their user objects already show no tag once its row is gone).
 */
export async function onGuildTagGuildDeleted(guildId: GuildID, hadTag: boolean): Promise<void> {
	if (!hadTag) return;
	try {
		const [{getKVClient}, {GuildTagLedger, tagGoneEntry}, {enqueueGuildTagJob}] = await Promise.all([
			import('@app/api/middleware/ServiceRegistry'),
			import('@app/api/guild_tag/GuildTagLedger'),
			import('@app/api/guild_tag/GuildTagService'),
		]);
		const ledgerAt = await new GuildTagLedger(getKVClient()).add(tagGoneEntry(guildId));
		await enqueueGuildTagJob({kind: 'tag_gone', guildId, ledgerAt});
	} catch (error) {
		Logger.error(
			{error, guildId: guildId.toString()},
			'Failed to queue clearing the tag wearers of a deleted community',
		);
	}
}

/** A custom emoji was deleted: a tag using it as its badge loses the badge. */
export async function onGuildTagEmojiDeleted(guildId: GuildID, emojiId: EmojiID): Promise<void> {
	const {getGuildTagService} = await import('@app/api/middleware/ServiceSingletons');
	await getGuildTagService().onEmojiDeleted(guildId, emojiId);
}

/** An invite was deleted: a tag offering it loses its invite code. */
export async function onGuildTagInviteDeleted(guildId: GuildID, code: string): Promise<void> {
	try {
		const current = (await tags.getManyGuildTags([guildId])).get(guildId);
		if (current?.inviteCode !== code) return;
		const {getGuildTagService} = await import('@app/api/middleware/ServiceSingletons');
		await getGuildTagService().onInviteDeleted(guildId, code);
	} catch (error) {
		Logger.error({error, guildId: guildId.toString()}, 'Failed to drop a deleted invite from a community tag');
	}
}
