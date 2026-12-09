// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {threadsRequest} from '@app/api/channel/tests/ThreadTestUtils';
import {clearChannelThreadsTaintCacheForTesting} from '@app/api/experiment/ChannelThreadsGate';
import {createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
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
});
