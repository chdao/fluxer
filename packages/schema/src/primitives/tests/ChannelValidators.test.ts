// SPDX-License-Identifier: AGPL-3.0-or-later

import {ChannelNameType, GeneralChannelNameType} from '@fluxer/schema/src/primitives/ChannelValidators';
import {describe, expect, it} from 'vitest';

describe('channel names', () => {
	it('keeps joiners inside emoji sequences', () => {
		for (const name of ['🧑‍💻', '🧝‌🏿', 'می‌خواهم']) {
			const general = GeneralChannelNameType.parse(name);
			expect(general).toBe(name);
			expect(ChannelNameType.parse(general)).toBe(name);
		}
	});

	it('drops stray joiners', () => {
		expect(GeneralChannelNameType.parse('‍general‌')).toBe('general');
		expect(GeneralChannelNameType.parse('a ‍ b')).toBe('a b');
	});
});

describe('custom emoji in channel names', () => {
	const tokens = ['<:party_blob:123456789012345678>', '<a:Dancing_Cat:987654321098765432>'];

	it('keeps a token verbatim in general names', () => {
		for (const token of tokens) {
			expect(GeneralChannelNameType.parse(`${token} Lounge`)).toBe(`${token} Lounge`);
			expect(GeneralChannelNameType.parse(`a${token}b`)).toBe(`a${token}b`);
		}
	});

	it('keeps a token verbatim in strict text channel names and sanitizes the rest', () => {
		expect(ChannelNameType.parse('<a:Dancing_Cat:987654321098765432> Hello World!')).toBe(
			'<a:Dancing_Cat:987654321098765432>-hello-world',
		);
		expect(ChannelNameType.parse('<:party_blob:123456789012345678>')).toBe('<:party_blob:123456789012345678>');
		expect(ChannelNameType.parse('🎉<:x1:5>🎉')).toBe('🎉<:x1:5>🎉');
	});

	it('still strips malformed tokens in strict names', () => {
		expect(ChannelNameType.parse('<:x:5>')).toBe('x5');
		expect(ChannelNameType.parse('<b:name:5>')).toBe('bname5');
		expect(ChannelNameType.parse('<:name:abc>')).toBe('nameabc');
	});

	it('keeps unicode emoji', () => {
		expect(GeneralChannelNameType.parse('🎉 party')).toBe('🎉 party');
		expect(ChannelNameType.parse('🎉 party')).toBe('🎉-party');
	});

	it('round-trips a general name through the strict type', () => {
		const general = GeneralChannelNameType.parse('<:party_blob:123456789012345678>-chat');
		expect(ChannelNameType.parse(general)).toBe(general);
	});
});
