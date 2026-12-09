// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	channelNameEditRange,
	channelNameEmojiMapLookup,
	channelNameEmojiPositionalLookup,
	channelNameEmojiToken,
	channelNameEmojiTokensByName,
	channelNameEmojiTokensInOrder,
	channelNameFromPlainText,
	channelNamePlainText,
	channelNamePlainTextWithPins,
	channelNameResponseFields,
	findChannelNameEmojiQuery,
	hasChannelNameEmoji,
	hasChannelNamePlainEmoji,
	insertIntoChannelName,
	mapChannelNameText,
	moveChannelNamePins,
	parseChannelNameEmoji,
	resolveSubmittedChannelName,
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

describe('channelNameFromPlainText', () => {
	const plantRub = '<a:PlantRub:1561987686485458968>';
	const byName = (entries: Array<[string, string]>) => channelNameEmojiMapLookup(new Map(entries));

	it('round-trips a name through its plain form and pins', () => {
		for (const name of [
			`General Zod ${plantRub}`,
			`<:blob:12>-x-<a:cat_2:34>`,
			`${plantRub}${plantRub}`,
			'<:a_:1> <:a_:2> <a:a_:3>',
		]) {
			const {text, pins} = channelNamePlainTextWithPins(name);
			expect(text).toBe(channelNamePlainText(name));
			expect(channelNameFromPlainText(text, {pins})).toBe(name);
		}
		expect(channelNamePlainText(`General Zod ${plantRub}`)).toBe('General Zod :PlantRub:');
	});

	it('leaves names without tokens unchanged', () => {
		for (const name of ['general', 'a :b: c', 'time: 12:30', '🎉 party', '::', ':PlantRub', 'x:y:z']) {
			expect(channelNameFromPlainText(name)).toBe(name);
			expect(channelNameFromPlainText(name, {resolve: () => null})).toBe(name);
		}
	});

	it('keeps an unknown or literal :word: as text', () => {
		const known = byName([['PlantRub', plantRub]]);
		expect(channelNameFromPlainText(':word: and :PlantRub:', {known})).toBe(`:word: and ${plantRub}`);
		expect(channelNameFromPlainText(':nope:', {known, resolve: () => undefined})).toBe(':nope:');
		expect(channelNameFromPlainText(':word:PlantRub:', {known})).toBe(`:word${plantRub}`);
		expect(channelNameFromPlainText(':plantrub:', {known})).toBe(':plantrub:');
	});

	it('resolves a typed name that is not known', () => {
		const resolve = (name: string) => (name === 'blob' ? '<:blob:12>' : null);
		expect(channelNameFromPlainText('a :blob: :zzz:', {resolve})).toBe('a <:blob:12> :zzz:');
	});

	it('prefers pins, then known tokens, then the resolver', () => {
		const known = byName([['blob', '<:blob:99>']]);
		const resolve = () => '<:blob:12>';
		expect(channelNameFromPlainText(':blob:', {known, resolve})).toBe('<:blob:99>');
		expect(
			channelNameFromPlainText(':blob: :blob:', {known, resolve, pins: [{start: 7, end: 13, token: '<:blob:5>'}]}),
		).toBe('<:blob:99> <:blob:5>');
	});

	it('never reads the inside of a token already in the text as :name:', () => {
		const known = byName([['blob', '<:blob:99>']]);
		expect(channelNameFromPlainText('<:blob:12> :blob:', {known})).toBe('<:blob:12> <:blob:99>');
	});

	it('keeps different ids for the same name when each is pinned', () => {
		const pins = [
			{start: 0, end: 6, token: '<:blob:1>'},
			{start: 7, end: 13, token: '<a:blob:2>'},
		];
		expect(channelNameFromPlainText(':blob: :blob:', {pins})).toBe('<:blob:1> <a:blob:2>');
	});

	it('drops a pin whose text no longer matches', () => {
		expect(channelNameFromPlainText(':blub:', {pins: [{start: 0, end: 6, token: '<:blob:1>'}]})).toBe(':blub:');
	});

	it('moves pins past edits and drops the ones an edit touches', () => {
		const {text, pins} = channelNamePlainTextWithPins('<:a_:1> mid <:a_:2>');
		expect(text).toBe(':a_: mid :a_:');
		// Delete the first emoji: the second keeps its id.
		const afterDelete = ' mid :a_:';
		const edit = channelNameEditRange(text, afterDelete);
		const moved = moveChannelNamePins(pins, edit.from, edit.to, edit.insertedLength);
		expect(channelNameFromPlainText(afterDelete, {pins: moved})).toBe(' mid <:a_:2>');
		// Type inside the text between them: both stay.
		const typed = ':a_: mild :a_:';
		const typedEdit = channelNameEditRange(text, typed);
		expect(
			channelNameFromPlainText(typed, {
				pins: moveChannelNamePins(pins, typedEdit.from, typedEdit.to, typedEdit.insertedLength),
			}),
		).toBe('<:a_:1> mild <:a_:2>');
	});

	it('keeps resolved tokens within the length limit without cutting one', () => {
		const resolve = (name: string) => `<:${name}:1234567890>`;
		const text = `${'x'.repeat(80)} :aa: :bb:`;
		// Each token is 12 characters longer than its :name:, so 90 + 12 would pass 100.
		expect(channelNameFromPlainText(text, {resolve, maxLength: 100})).toBe(text);
		const shorter = `${'x'.repeat(70)} :aa: :bb:`;
		const saved = channelNameFromPlainText(shorter, {resolve, maxLength: 100});
		expect(saved).toBe(`${'x'.repeat(70)} <:aa:1234567890> :bb:`);
		expect(saved.length).toBeLessThanOrEqual(100);
		expect(channelNameFromPlainText(shorter, {resolve})).toBe(`${'x'.repeat(70)} <:aa:1234567890> <:bb:1234567890>`);
	});

	it('always keeps known and pinned tokens, counting them against the limit first', () => {
		const known = byName([['bb', '<:bb:1234567890>']]);
		const resolve = (name: string) => `<:${name}:1234567890>`;
		const text = `${'x'.repeat(70)} :aa: :bb:`;
		expect(channelNameFromPlainText(text, {known, resolve, maxLength: 100})).toBe(
			`${'x'.repeat(70)} :aa: <:bb:1234567890>`,
		);
		const pins = [{start: 76, end: 80, token: '<:bb:1234567890>'}];
		expect(channelNameFromPlainText(text, {pins, resolve, maxLength: 100})).toBe(
			`${'x'.repeat(70)} :aa: <:bb:1234567890>`,
		);
	});

	it('looks tokens up by position', () => {
		const lookup = channelNameEmojiPositionalLookup(channelNameEmojiTokensInOrder('<:a_:1> <:a_:2>'));
		expect(channelNameFromPlainText(':a_: :a_: :a_:', {known: lookup})).toBe('<:a_:1> <:a_:2> <:a_:2>');
		expect(channelNameEmojiTokensByName('<:blob:1> <a:blob:2>').get('blob')).toBe('<a:blob:2>');
	});
});

describe('channelNameResponseFields', () => {
	it('sends the plain name and the token form only when there are tokens', () => {
		expect(channelNameResponseFields('General Zod <a:PlantRub:1561987686485458968>')).toEqual({
			name: 'General Zod :PlantRub:',
			rich_name: 'General Zod <a:PlantRub:1561987686485458968>',
		});
		expect(channelNameResponseFields('general :x: 🎉')).toEqual({name: 'general :x: 🎉'});
		expect(channelNameResponseFields(null)).toEqual({name: null});
		expect(channelNameResponseFields(undefined)).toEqual({name: undefined});
	});
});

describe('resolveSubmittedChannelName', () => {
	const guildEmojis = [
		{id: '30', name: 'blob', animated: false},
		{id: '20', name: 'blob', animated: true},
		{id: 40n, name: 'cat', animated: false},
	];

	it('restores same-named emoji with different ids by position', () => {
		const currentName = '<:a_:1> <:a_:2>';
		expect(resolveSubmittedChannelName(':a_: :a_:', {currentName, guildEmojis})).toBe(currentName);
		expect(resolveSubmittedChannelName(':a_: x :a_: :a_:', {currentName})).toBe('<:a_:1> x <:a_:2> <:a_:2>');
	});

	it('restores tokens from the current name first', () => {
		expect(resolveSubmittedChannelName('Zod :blob: :cat:', {currentName: 'x <:blob:99>', guildEmojis})).toBe(
			'Zod <:blob:99> <:cat:40>',
		);
	});

	it('picks the lowest id when guild emoji share a name', () => {
		expect(resolveSubmittedChannelName(':blob:', {guildEmojis})).toBe('<a:blob:20>');
	});

	it('leaves unknown names, tokens and plain names alone', () => {
		expect(resolveSubmittedChannelName(':nope: <:blob:5>', {guildEmojis})).toBe(':nope: <:blob:5>');
		expect(resolveSubmittedChannelName('general', {guildEmojis})).toBe('general');
		expect(resolveSubmittedChannelName(':blob:', {})).toBe(':blob:');
	});

	it('detects names that could resolve', () => {
		expect(hasChannelNamePlainEmoji('a :blob: b')).toBe(true);
		expect(hasChannelNamePlainEmoji('<:blob:12> b')).toBe(false);
		expect(hasChannelNamePlainEmoji('time 12:30')).toBe(false);
	});
});
