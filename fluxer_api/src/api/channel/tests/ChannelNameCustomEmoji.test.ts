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
			expect(channel.name).toBe(created);
			expect((await rename(token, channel.id, renamed)).name).toBe(renamed);
			const fetched = await threadsRequest<ChannelResponse>(harness, token).get(`/channels/${channel.id}`).execute();
			expect(fetched.name).toBe(renamed);
		}
	});

	it('sanitizes the text around a token in a strict text channel name but keeps the token', async () => {
		const {token, guildId} = await setup();
		const channel = await create(token, guildId, `${ANIMATED} Hello World`, ChannelTypes.GUILD_TEXT);
		expect(channel.name).toBe(`${ANIMATED}-hello-world`);
	});

	it('keeps unicode emoji', async () => {
		const {token, guildId} = await setup();
		const channel = await create(token, guildId, '🎉-party', ChannelTypes.GUILD_TEXT);
		expect(channel.name).toBe('🎉-party');
	});

	it('keeps tokens verbatim on thread and forum post names', async () => {
		const {token, guildId} = await setup();
		const text = await create(token, guildId, 'general', ChannelTypes.GUILD_TEXT);
		const thread = await threadsRequest<ChannelResponse>(harness, token)
			.post(`/channels/${text.id}/threads`)
			.body({name: `${STATIC} Topic`, type: ChannelTypes.PUBLIC_THREAD})
			.expect(201)
			.execute();
		expect(thread.name).toBe(`${STATIC} Topic`);
		expect((await rename(token, thread.id, `${ANIMATED} Renamed`)).name).toBe(`${ANIMATED} Renamed`);

		const forum = await create(token, guildId, 'forum', ChannelTypes.GUILD_FORUM);
		const post = await threadsRequest<StartForumThreadResponse>(harness, token)
			.post(`/channels/${forum.id}/threads`)
			.body({name: `${ANIMATED} Post`, message: {content: 'hello'}})
			.expect(201)
			.execute();
		expect(post.name).toBe(`${ANIMATED} Post`);
		expect((await rename(token, post.id, `${STATIC} Post`)).name).toBe(`${STATIC} Post`);
	});
});
