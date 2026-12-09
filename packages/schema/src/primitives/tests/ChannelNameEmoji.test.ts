// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	channelNamePlainText,
	hasChannelNameEmoji,
	mapChannelNameText,
	parseChannelNameEmoji,
} from '@fluxer/schema/src/primitives/ChannelNameEmoji';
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
