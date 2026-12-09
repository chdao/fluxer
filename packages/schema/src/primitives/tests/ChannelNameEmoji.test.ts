// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	channelNameEmojiToken,
	channelNamePlainText,
	findChannelNameEmojiQuery,
	hasChannelNameEmoji,
	insertIntoChannelName,
	mapChannelNameText,
	parseChannelNameEmoji,
} from '@fluxer/schema/src/primitives/ChannelNameEmoji';
import {ChannelNameType} from '@fluxer/schema/src/primitives/ChannelValidators';
import {describe, expect, it} from 'vitest';

describe('parseChannelNameEmoji', () => {
	it('parses static and animated tokens between text', () => {
		expect(parseChannelNameEmoji('a<:blob:12>b<a:cat_2:34>')).toEqual([
			{kind: 'text', text: 'a'},
			{kind: 'emoji', id: '12', name: 'blob', animated: false, token: '<:blob:12>'},
			{kind: 'text', text: 'b'},
			{kind: 'emoji', id: '34', name: 'cat_2', animated: true, token: '<a:cat_2:34>'},
		]);
	});

	it('leaves malformed tokens as text', () => {
		for (const name of ['<:x:1>', '<:bad-name:1>', '<:name:>', '<:name:0>', '<b:name:1>', '<:name:1', ':name:']) {
			expect(parseChannelNameEmoji(name)).toEqual([{kind: 'text', text: name}]);
			expect(hasChannelNameEmoji(name)).toBe(false);
		}
		expect(parseChannelNameEmoji(`<:${'a'.repeat(33)}:1>`)).toHaveLength(1);
		expect(parseChannelNameEmoji(`<:${'a'.repeat(33)}:1>`)[0].kind).toBe('text');
	});

	it('handles names with unicode emoji and no tokens', () => {
		expect(parseChannelNameEmoji('🎉 party')).toEqual([{kind: 'text', text: '🎉 party'}]);
		expect(parseChannelNameEmoji('')).toEqual([]);
	});
});

describe('channelNamePlainText', () => {
	it('turns tokens into :name:', () => {
		expect(channelNamePlainText('<a:Dancing_Cat:98>-lounge 🎉 <:blob:1>')).toBe(':Dancing_Cat:-lounge 🎉 :blob:');
		expect(channelNamePlainText('general')).toBe('general');
		expect(channelNamePlainText('<:x:1>')).toBe('<:x:1>');
	});

	it('is stable across repeated calls (no shared regex state)', () => {
		expect(hasChannelNameEmoji('<:blob:1>')).toBe(true);
		expect(hasChannelNameEmoji('<:blob:1>')).toBe(true);
	});
});

describe('mapChannelNameText', () => {
	it('transforms only the text between tokens', () => {
		expect(mapChannelNameText('AB<:Blob:1>CD', (text) => text.toLowerCase())).toBe('ab<:Blob:1>cd');
	});
});

describe('channel name field helpers', () => {
	it('builds tokens', () => {
		expect(channelNameEmojiToken({id: '12', name: 'blob'})).toBe('<:blob:12>');
		expect(channelNameEmojiToken({id: '34', name: 'cat', animated: true})).toBe('<a:cat:34>');
	});

	it('finds the :name being typed before the cursor', () => {
		expect(findChannelNameEmojiQuery('hello :bl', 9)).toEqual({start: 6, query: 'bl'});
		expect(findChannelNameEmojiQuery(':party', 6)).toEqual({start: 0, query: 'party'});
		expect(findChannelNameEmojiQuery('a-:party-room', 8)).toEqual({start: 2, query: 'party'});
	});

	it('ignores too-short queries, finished shortcodes and tokens', () => {
		expect(findChannelNameEmojiQuery('hello :b', 8)).toBeNull();
		expect(findChannelNameEmojiQuery(':blob:', 6)).toBeNull();
		expect(findChannelNameEmojiQuery('<:blob', 6)).toBeNull();
		expect(findChannelNameEmojiQuery('<a:blob', 7)).toBeNull();
		expect(findChannelNameEmojiQuery('<:blob:12>', 10)).toBeNull();
		expect(findChannelNameEmojiQuery('time12:30', 9)).toBeNull();
	});

	it('inserts at the query and puts the cursor after it', () => {
		expect(insertIntoChannelName('hi :bl rest', 3, 6, '<:blob:12>')).toEqual({
			value: 'hi <:blob:12> rest',
			cursor: 13,
		});
		expect(insertIntoChannelName('ab', 5, 9, '🎉')).toEqual({value: 'ab🎉', cursor: 4});
	});

	it('a picked token survives the strict text channel sanitizer', () => {
		const {value} = insertIntoChannelName(
			'Party ',
			6,
			6,
			channelNameEmojiToken({id: '9', name: 'Cat', animated: true}),
		);
		expect(ChannelNameType.parse(value)).toBe('party-<a:Cat:9>');
	});
});
