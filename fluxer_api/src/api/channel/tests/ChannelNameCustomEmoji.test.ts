// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createFriendship, createGroupDmChannel} from '@app/api/channel/tests/ChannelTestUtils';
import {threadsRequest} from '@app/api/channel/tests/ThreadTestUtils';
import {createEmoji, getPngDataUrl} from '@app/api/emoji/tests/EmojiTestUtils';
import {clearChannelThreadsTaintCacheForTesting} from '@app/api/experiment/ChannelThreadsGate';
import {createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {ChannelTypes, MessageTypes} from '@fluxer/constants/src/ChannelConstants';
import type {ChannelResponse} from '@fluxer/schema/src/domains/channel/ChannelSchemas';
import type {StartForumThreadResponse} from '@fluxer/schema/src/domains/channel/ForumRequestSchemas';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

const STATIC = '<:party_blob:123456789012345678>';
const ANIMATED = '<a:Dancing_Cat:987654321098765432>';

/** The name as the API stores it: `rich_name` when the name holds tokens, else `name`. */
function stored(channel: ChannelResponse): string | null | undefined {
	return channel.rich_name ?? channel.name;
}

/** What `name` looks like for clients that do not read `rich_name`. */
function plain(name: string): string {
	return name.replace(/<a?:([A-Za-z0-9_]+):\d+>/g, ':$1:');
}

describe('custom emoji tokens in channel names', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		clearChannelThreadsTaintCacheForTesting();
	});

	afterAll(async () => {
		clearChannelThreadsTaintCacheForTesting();
		await harness.shutdown();
	});

	async function setup() {
		const owner = await createTestAccount(harness);
		await ensureSessionStarted(harness, owner.token);
		const guild = await createGuild(harness, owner.token, 'emoji names');
		return {token: owner.token, guildId: guild.id};
	}

	async function create(token: string, guildId: string, name: string, type: number): Promise<ChannelResponse> {
		return threadsRequest<ChannelResponse>(harness, token)
			.post(`/guilds/${guildId}/channels`)
			.body({name, type})
			.expect(200)
			.execute();
	}

	async function rename(token: string, channelId: string, name: string): Promise<ChannelResponse> {
		return threadsRequest<ChannelResponse>(harness, token)
			.patch(`/channels/${channelId}`)
			.body({name})
			.expect(200)
			.execute();
	}

	it('keeps tokens verbatim on create and rename of text, voice, category and forum channels', async () => {
		const {token, guildId} = await setup();
		const cases: Array<[number, string, string]> = [
			[ChannelTypes.GUILD_TEXT, `${ANIMATED}-chat`, `${STATIC}-lounge`],
			[ChannelTypes.GUILD_VOICE, `${STATIC} Voice`, `${ANIMATED} 🎉 Party`],
			[ChannelTypes.GUILD_CATEGORY, `${ANIMATED} Stuff`, `Things ${STATIC}`],
			[ChannelTypes.GUILD_FORUM, `${STATIC}-forum`, `${ANIMATED}-ideas`],
		];
		for (const [type, created, renamed] of cases) {
			const channel = await create(token, guildId, created, type);
			expect(channel.rich_name).toBe(created);
			expect(channel.name).toBe(plain(created));
			const afterRename = await rename(token, channel.id, renamed);
			expect(afterRename.rich_name).toBe(renamed);
			expect(afterRename.name).toBe(plain(renamed));
			const fetched = await threadsRequest<ChannelResponse>(harness, token).get(`/channels/${channel.id}`).execute();
			expect(fetched.rich_name).toBe(renamed);
			expect(fetched.name).toBe(plain(renamed));
		}
	});

	it('sanitizes the text around a token in a strict text channel name but keeps the token', async () => {
		const {token, guildId} = await setup();
		const channel = await create(token, guildId, `${ANIMATED} Hello World`, ChannelTypes.GUILD_TEXT);
		expect(stored(channel)).toBe(`${ANIMATED}-hello-world`);
	});

	it('keeps unicode emoji', async () => {
		const {token, guildId} = await setup();
		const channel = await create(token, guildId, '🎉-party', ChannelTypes.GUILD_TEXT);
		expect(channel.name).toBe('🎉-party');
		expect(channel.rich_name).toBeUndefined();
	});

	it('keeps tokens verbatim on thread and forum post names', async () => {
		const {token, guildId} = await setup();
		const text = await create(token, guildId, 'general', ChannelTypes.GUILD_TEXT);
		const thread = await threadsRequest<ChannelResponse>(harness, token)
			.post(`/channels/${text.id}/threads`)
			.body({name: `${STATIC} Topic`, type: ChannelTypes.PUBLIC_THREAD})
			.expect(201)
			.execute();
		expect(stored(thread)).toBe(`${STATIC} Topic`);
		expect(thread.name).toBe(':party_blob: Topic');
		expect(stored(await rename(token, thread.id, `${ANIMATED} Renamed`))).toBe(`${ANIMATED} Renamed`);

		const forum = await create(token, guildId, 'forum', ChannelTypes.GUILD_FORUM);
		const post = await threadsRequest<StartForumThreadResponse>(harness, token)
			.post(`/channels/${forum.id}/threads`)
			.body({name: `${ANIMATED} Post`, message: {content: 'hello'}})
			.expect(201)
			.execute();
		expect(stored(post)).toBe(`${ANIMATED} Post`);
		expect(stored(await rename(token, post.id, `${STATIC} Post`))).toBe(`${STATIC} Post`);
	});

	it('lists guild channels with the plain name and rich_name', async () => {
		const {token, guildId} = await setup();
		await create(token, guildId, `General Zod ${ANIMATED}`, ChannelTypes.GUILD_VOICE);
		const channels = await threadsRequest<Array<ChannelResponse>>(harness, token)
			.get(`/guilds/${guildId}/channels`)
			.execute();
		const zod = channels.find((channel) => channel.rich_name === `General Zod ${ANIMATED}`);
		expect(zod?.name).toBe('General Zod :Dancing_Cat:');
		for (const channel of channels.filter((c) => c !== zod)) expect(channel.rich_name).toBeUndefined();
	});

	it('keeps the emoji when a client saves the plain name back', async () => {
		const {token, guildId} = await setup();
		const channel = await create(token, guildId, `General Zod ${ANIMATED}`, ChannelTypes.GUILD_VOICE);
		const saved = await rename(token, channel.id, 'General Zod :Dancing_Cat: v2');
		expect(saved.rich_name).toBe(`General Zod ${ANIMATED} v2`);
		expect(saved.name).toBe('General Zod :Dancing_Cat: v2');

		const text = await create(token, guildId, `${STATIC}-chat`, ChannelTypes.GUILD_TEXT);
		expect(stored(await rename(token, text.id, ':party_blob:-chat'))).toBe(`${STATIC}-chat`);

		const thread = await threadsRequest<ChannelResponse>(harness, token)
			.post(`/channels/${text.id}/threads`)
			.body({name: `${STATIC} Topic`, type: ChannelTypes.PUBLIC_THREAD})
			.expect(201)
			.execute();
		expect(stored(await rename(token, thread.id, ':party_blob: Topic 2'))).toBe(`${STATIC} Topic 2`);
	});

	it("turns :name: of the guild's custom emoji into a token on create and rename", async () => {
		const {token, guildId} = await setup();
		const emoji = await createEmoji(harness, token, guildId, {name: 'PlantRub', image: getPngDataUrl()});
		const emojiToken = `<:PlantRub:${emoji.id}>`;
		const channel = await create(token, guildId, 'General Zod :PlantRub:', ChannelTypes.GUILD_VOICE);
		expect(channel.rich_name).toBe(`General Zod ${emojiToken}`);
		expect(channel.name).toBe('General Zod :PlantRub:');
		const text = await create(token, guildId, 'general', ChannelTypes.GUILD_TEXT);
		expect(stored(await rename(token, text.id, ':PlantRub:-chat'))).toBe(`${emojiToken}-chat`);
	});

	it('keeps unknown :name: text literal', async () => {
		const {token, guildId} = await setup();
		const channel = await create(token, guildId, 'Time :nope: 12:30', ChannelTypes.GUILD_VOICE);
		expect(channel.name).toBe('Time :nope: 12:30');
		expect(channel.rich_name).toBeUndefined();
	});

	it('rejects a name that tokens would push past 100 characters', async () => {
		const {token, guildId} = await setup();
		const emoji = await createEmoji(harness, token, guildId, {name: 'blob', image: getPngDataUrl()});
		const name = `${'x'.repeat(92)} :blob:`;
		expect(name.length).toBeLessThanOrEqual(100);
		expect(`${'x'.repeat(92)} <:blob:${emoji.id}>`.length).toBeGreaterThan(100);
		await threadsRequest(harness, token)
			.post(`/guilds/${guildId}/channels`)
			.body({name, type: ChannelTypes.GUILD_VOICE})
			.expect(400)
			.execute();
		const channel = await create(token, guildId, 'short', ChannelTypes.GUILD_VOICE);
		await threadsRequest(harness, token).patch(`/channels/${channel.id}`).body({name}).expect(400).execute();
	});

	async function messages(token: string, channelId: string): Promise<Array<{type: number; content: string}>> {
		return threadsRequest<Array<{type: number; content: string}>>(harness, token)
			.get(`/channels/${channelId}/messages`)
			.execute();
	}

	it('keeps same-named emoji with different ids when the plain name is saved back', async () => {
		const {token, guildId} = await setup();
		const both = '<:a_x:111111111111111111> <a:a_x:222222222222222222>';
		const voice = await create(token, guildId, both, ChannelTypes.GUILD_VOICE);
		expect(voice.name).toBe(':a_x: :a_x:');
		expect((await rename(token, voice.id, ':a_x: :a_x:')).rich_name).toBe(both);
		expect((await rename(token, voice.id, ':a_x: :a_x: :a_x:')).rich_name).toBe(`${both} <a:a_x:222222222222222222>`);

		const text = await create(token, guildId, 'general', ChannelTypes.GUILD_TEXT);
		const thread = await threadsRequest<ChannelResponse>(harness, token)
			.post(`/channels/${text.id}/threads`)
			.body({name: `${both} Topic`, type: ChannelTypes.PUBLIC_THREAD})
			.expect(201)
			.execute();
		expect(stored(await rename(token, thread.id, ':a_x: :a_x: Topic'))).toBe(`${both} Topic`);
		const renames = (await messages(token, thread.id)).filter((m) => m.type === MessageTypes.CHANNEL_NAME_CHANGE);
		expect(renames).toHaveLength(0);
	});

	it('writes plain names into rename and thread-created system messages', async () => {
		const {token, guildId} = await setup();
		const text = await create(token, guildId, 'general', ChannelTypes.GUILD_TEXT);
		const thread = await threadsRequest<ChannelResponse>(harness, token)
			.post(`/channels/${text.id}/threads`)
			.body({name: `${STATIC} Topic`, type: ChannelTypes.PUBLIC_THREAD})
			.expect(201)
			.execute();
		const created = (await messages(token, text.id)).find((m) => m.type === MessageTypes.THREAD_CREATED);
		expect(created?.content).toBe(':party_blob: Topic');
		await rename(token, thread.id, `${ANIMATED} Renamed`);
		const renamed = (await messages(token, thread.id)).find((m) => m.type === MessageTypes.CHANNEL_NAME_CHANGE);
		expect(renamed?.content).toBe(':Dancing_Cat: Renamed');
	});

	it("resolves :name: of the guild's emoji when a thread is created", async () => {
		const {token, guildId} = await setup();
		const emoji = await createEmoji(harness, token, guildId, {name: 'PlantRub', image: getPngDataUrl()});
		const text = await create(token, guildId, 'general', ChannelTypes.GUILD_TEXT);
		const thread = await threadsRequest<ChannelResponse>(harness, token)
			.post(`/channels/${text.id}/threads`)
			.body({name: ':PlantRub: Topic :nope:', type: ChannelTypes.PUBLIC_THREAD})
			.expect(201)
			.execute();
		expect(thread.rich_name).toBe(`<:PlantRub:${emoji.id}> Topic :nope:`);
	});

	it('keeps group DM emoji when the plain name is saved back, with a plain rename message', async () => {
		const owner = await createTestAccount(harness);
		const a = await createTestAccount(harness);
		const b = await createTestAccount(harness);
		for (const account of [owner, a, b]) await ensureSessionStarted(harness, account.token);
		await createFriendship(harness, owner, a);
		await createFriendship(harness, owner, b);
		const group = await createGroupDmChannel(harness, owner.token, [a.userId, b.userId]);
		const named = await rename(owner.token, group.id, `Crew ${STATIC}`);
		expect(named.rich_name).toBe(`Crew ${STATIC}`);
		expect(named.name).toBe('Crew :party_blob:');
		expect((await rename(owner.token, group.id, 'Crew :party_blob: 2')).rich_name).toBe(`Crew ${STATIC} 2`);
		const renames = (await messages(owner.token, group.id)).filter((m) => m.type === MessageTypes.CHANNEL_NAME_CHANGE);
		expect(renames.map((m) => m.content)).toEqual(expect.arrayContaining(['Crew :party_blob:', 'Crew :party_blob: 2']));
	});

	it('gives mention_channels the rich name of a channel whose name holds custom emoji', async () => {
		const {token, guildId} = await setup();
		const general = await create(token, guildId, 'general', ChannelTypes.GUILD_TEXT);
		const party = await create(token, guildId, `${STATIC}-party`, ChannelTypes.GUILD_TEXT);
		type Mentions = {mention_channels?: Array<{id: string; name: string; rich_name?: string; type: number}> | null};
		const sent = await threadsRequest<Mentions>(harness, token)
			.post(`/channels/${general.id}/messages`)
			.body({content: `see <#${party.id}> and <#${general.id}>`})
			.expect(200)
			.execute();
		const byId = new Map((sent.mention_channels ?? []).map((mention) => [mention.id, mention]));
		expect(byId.get(party.id)).toEqual({
			id: party.id,
			name: ':party_blob:-party',
			rich_name: `${STATIC}-party`,
			type: ChannelTypes.GUILD_TEXT,
		});
		expect(byId.get(general.id)).toEqual({id: general.id, name: 'general', type: ChannelTypes.GUILD_TEXT});
		const listed = await threadsRequest<Array<Mentions>>(harness, token)
			.get(`/channels/${general.id}/messages`)
			.execute();
		expect(listed[0]?.mention_channels?.find((mention) => mention.id === party.id)?.rich_name).toBe(`${STATIC}-party`);
	});
});
