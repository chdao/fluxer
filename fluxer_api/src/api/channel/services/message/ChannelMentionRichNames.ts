// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID} from '@app/api/BrandedTypes';
import {ChannelDataRepository} from '@app/api/channel/repositories/ChannelDataRepository';
import {Logger} from '@app/api/Logger';
import {
	channelNamePlainText,
	hasChannelNameEmoji,
	hasChannelNamePlainEmoji,
} from '@fluxer/schema/src/primitives/ChannelNameEmoji';

interface ChannelMentionEntry {
	id: string;
	name: string;
	rich_name?: string;
}

interface MessageWithChannelMentions {
	mention_channels?: Array<ChannelMentionEntry> | null;
	referenced_message?: MessageWithChannelMentions | null;
	message_snapshots?: Array<{mention_channels?: Array<ChannelMentionEntry> | null}> | null;
}

/** The stored names (with tokens) of these channels; a channel that is gone is left out. */
type ChannelStoredNames = (channelIds: Array<ChannelID>) => Promise<Map<string, string>>;

const storedNamesFromDatabase: ChannelStoredNames = async (channelIds) => {
	const channels = await new ChannelDataRepository().listChannels(channelIds);
	const names = new Map<string, string>();
	for (const channel of channels) {
		if (channel.name) names.set(channel.id.toString(), channel.name);
	}
	return names;
};

function collect(message: MessageWithChannelMentions | null | undefined, into: Array<ChannelMentionEntry>): void {
	if (!message) return;
	for (const mention of message.mention_channels ?? []) into.push(mention);
	for (const snapshot of message.message_snapshots ?? []) {
		for (const mention of snapshot.mention_channels ?? []) into.push(mention);
	}
	collect(message.referenced_message, into);
}

/**
 * Sets `rich_name` on the `mention_channels` entries of these message responses, in place, the way channel objects
 * carry it: only when the stored name holds a custom emoji token. The messages service builds `mention_channels`
 * from the gateway's answer and keeps only `id`, `name` and `type`, so a client that has not loaded the channel
 * would otherwise show `:name:` text. Only entries whose plain name has a `:name:` are looked up (one batched read),
 * and `rich_name` is set only when it matches the entry's `name`, so a rename in between never mixes two names.
 * Never rejects: on a failed read the entries stay as they are.
 */
export async function decorateChannelMentionRichNames(
	messages: ReadonlyArray<MessageWithChannelMentions>,
	storedNames: ChannelStoredNames = storedNamesFromDatabase,
): Promise<void> {
	const entries: Array<ChannelMentionEntry> = [];
	for (const message of messages) collect(message, entries);
	const wanted = entries.filter((entry) => entry.rich_name === undefined && hasChannelNamePlainEmoji(entry.name));
	if (wanted.length === 0) return;
	const ids = [...new Set(wanted.map((entry) => entry.id))];
	let names: Map<string, string>;
	try {
		names = await storedNames(ids.map((id) => createChannelID(BigInt(id))));
	} catch (error) {
		Logger.warn({error}, '[channel-mention-rich-names] could not read channel names');
		return;
	}
	for (const entry of wanted) {
		const stored = names.get(entry.id);
		if (stored && hasChannelNameEmoji(stored) && channelNamePlainText(stored) === entry.name) {
			entry.rich_name = stored;
		}
	}
}
