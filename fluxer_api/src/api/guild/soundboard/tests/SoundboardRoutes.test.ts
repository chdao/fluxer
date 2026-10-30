// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuild, getGuildChannels} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import {SOUNDBOARD_DEFAULT_SOUNDS} from '@fluxer/constants/src/SoundboardConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import type {
	SoundboardSoundListResponse,
	SoundboardSoundResponse,
} from '@fluxer/schema/src/domains/guild/GuildSoundboardSchemas';
import {afterAll, beforeAll, beforeEach, describe, expect, test} from 'vitest';

const UNKNOWN_SOUND_ID = '1420000000000000999';

describe('Soundboard routes', () => {
	let harness: ApiTestHarness;
	let owner: TestAccount;
	let guild: GuildResponse;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	beforeEach(async () => {
		await harness.reset();
		owner = await createTestAccount(harness);
		await ensureSessionStarted(harness, owner.token);
		guild = await createGuild(harness, owner.token, 'Soundboard Guild');
	});
	afterAll(async () => {
		await harness?.shutdown();
	});

	test('lists the built-in default sounds', async () => {
		const sounds = await createBuilder<Array<SoundboardSoundResponse>>(harness, owner.token)
			.get('/soundboard-default-sounds')
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(sounds.map((sound) => sound.sound_id)).toEqual(SOUNDBOARD_DEFAULT_SOUNDS.map((sound) => sound.sound_id));
		for (const sound of sounds) {
			expect(sound).toMatchObject({guild_id: null, user_id: null, url: null, available: true});
		}
	});

	test('lists an empty soundboard for members and hides it from outsiders', async () => {
		const list = await createBuilder<SoundboardSoundListResponse>(harness, owner.token)
			.get(`/guilds/${guild.id}/soundboard-sounds`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(list).toEqual({items: []});
		const outsider = await createTestAccount(harness);
		await createBuilder(harness, outsider.token)
			.get(`/guilds/${guild.id}/soundboard-sounds`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_GUILD)
			.execute();
	});

	test('reports unknown sounds', async () => {
		await createBuilder(harness, owner.token)
			.get(`/guilds/${guild.id}/soundboard-sounds/${UNKNOWN_SOUND_ID}`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_SOUNDBOARD_SOUND)
			.execute();
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guild.id}/soundboard-sounds/${UNKNOWN_SOUND_ID}`)
			.body({name: 'renamed'})
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_SOUNDBOARD_SOUND)
			.execute();
		await createBuilder(harness, owner.token)
			.delete(`/guilds/${guild.id}/soundboard-sounds/${UNKNOWN_SOUND_ID}`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_SOUNDBOARD_SOUND)
			.execute();
	});

	test('rejects uploads that are not audio', async () => {
		await createBuilder(harness, owner.token)
			.post(`/guilds/${guild.id}/soundboard-sounds`)
			.body({name: 'not audio', sound: Buffer.from('definitely not audio').toString('base64')})
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
	});

	test('only plays sounds for users connected to a voice channel', async () => {
		const channels = await getGuildChannels(harness, owner.token, guild.id);
		const voiceChannel = channels.find((channel) => channel.type === ChannelTypes.GUILD_VOICE);
		const textChannel = channels.find((channel) => channel.type === ChannelTypes.GUILD_TEXT);
		expect(voiceChannel).toBeDefined();
		expect(textChannel).toBeDefined();
		await createBuilder(harness, owner.token)
			.post(`/channels/${voiceChannel!.id}/send-soundboard-sound`)
			.body({sound_id: SOUNDBOARD_DEFAULT_SOUNDS[0]!.sound_id})
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.USER_NOT_IN_VOICE)
			.execute();
		await createBuilder(harness, owner.token)
			.post(`/channels/${textChannel!.id}/send-soundboard-sound`)
			.body({sound_id: SOUNDBOARD_DEFAULT_SOUNDS[0]!.sound_id})
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
	});
});
