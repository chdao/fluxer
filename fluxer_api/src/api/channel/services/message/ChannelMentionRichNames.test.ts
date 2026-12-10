// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID} from '@app/api/BrandedTypes';
import {decorateChannelMentionRichNames} from '@app/api/channel/services/message/ChannelMentionRichNames';
import {describe, expect, it, vi} from 'vitest';

const TOKEN = '<:blob:123456789012345678>';

function lookup(names: Record<string, string>) {
	return vi.fn(async (ids: Array<ChannelID>) => {
		const found = new Map<string, string>();
		for (const id of ids) {
			const name = names[id.toString()];
			if (name !== undefined) found.set(id.toString(), name);
		}
		return found;
	});
}

describe('decorateChannelMentionRichNames', () => {
	it('sets rich_name on entries whose stored name holds a token, in replies and snapshots too', async () => {
		const message = {
			mention_channels: [
				{id: '1', name: ':blob:-chat', type: 0},
				{id: '2', name: 'general', type: 0},
			],
			referenced_message: {mention_channels: [{id: '1', name: ':blob:-chat', type: 0}]},
			message_snapshots: [{mention_channels: [{id: '3', name: ':blob: voice', type: 2}]}],
		};
		const names = lookup({'1': `${TOKEN}-chat`, '2': 'general', '3': `${TOKEN} voice`});
		await decorateChannelMentionRichNames([message], names);
		expect(message.mention_channels).toEqual([
			{id: '1', name: ':blob:-chat', rich_name: `${TOKEN}-chat`, type: 0},
			{id: '2', name: 'general', type: 0},
		]);
		expect(message.referenced_message.mention_channels[0]).toMatchObject({rich_name: `${TOKEN}-chat`});
		expect(message.message_snapshots[0].mention_channels[0]).toMatchObject({rich_name: `${TOKEN} voice`});
		// Only names with `:name:` are read, once each.
		expect(names).toHaveBeenCalledTimes(1);
		expect(names.mock.calls[0][0].map(String).sort()).toEqual(['1', '3']);
	});

	it('reads nothing when no name could hold an emoji', async () => {
		const names = lookup({});
		await decorateChannelMentionRichNames([{mention_channels: [{id: '2', name: 'general'}]}, {}], names);
		expect(names).not.toHaveBeenCalled();
	});

	it('leaves literal :word: names and names renamed since alone', async () => {
		const message = {
			mention_channels: [
				{id: '1', name: ':literal: text'},
				{id: '2', name: ':blob:-old'},
			],
		};
		await decorateChannelMentionRichNames([message], lookup({'1': ':literal: text', '2': `${TOKEN}-new`}));
		expect(message.mention_channels).toEqual([
			{id: '1', name: ':literal: text'},
			{id: '2', name: ':blob:-old'},
		]);
	});

	it('keeps the entries as they are when the read fails', async () => {
		const message = {mention_channels: [{id: '1', name: ':blob:-chat'}]};
		await decorateChannelMentionRichNames([message], async () => {
			throw new Error('down');
		});
		expect(message.mention_channels).toEqual([{id: '1', name: ':blob:-chat'}]);
	});
});
