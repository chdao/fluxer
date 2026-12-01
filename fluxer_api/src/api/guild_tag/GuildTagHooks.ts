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
 * A community with a tag is about to be deleted: its removal walk is recorded on the ledger first, so that a deletion
 * interrupted after its row is gone is still walked (the cron queues the entry again). Answers the entry's time, or
 * null when there is nothing to record or recording failed (logged; the walk is still queued afterwards).
 */
export async function onGuildTagGuildDeleting(guildId: GuildID, hadTag: boolean): Promise<number | null> {
	if (!hadTag) return null;
	try {
		const [{getKVClient}, {GuildTagLedger, tagGoneEntry}] = await Promise.all([
			import('@app/api/middleware/ServiceRegistry'),
			import('@app/api/guild_tag/GuildTagLedger'),
		]);
		return await new GuildTagLedger(getKVClient()).add(tagGoneEntry(guildId));
	} catch (error) {
		Logger.error({error, guildId: guildId.toString()}, 'Failed to record clearing the tag wearers of a community');
		return null;
	}
}

/**
 * A community that had a tag is deleted, its row gone: its removal walk is queued now, so that it finds no community
 * (no tag) and clears every wearer's choice. Queued earlier, a free worker would run it while the community still had
 * its tag, and stop. Their user objects show no tag from the moment the row is gone.
 */
export async function onGuildTagGuildDeleted(
	guildId: GuildID,
	hadTag: boolean,
	ledgerAt: number | null,
): Promise<void> {
	if (!hadTag) return;
	try {
		const {enqueueGuildTagJob} = await import('@app/api/guild_tag/GuildTagService');
		await enqueueGuildTagJob({kind: 'tag_gone', guildId, ...(ledgerAt === null ? {} : {ledgerAt})});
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
