// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createSoundboardSoundID, createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {encodeSoundboardAudioAsOpus} from '@app/api/guild/soundboard/SoundboardAudioEncoding';
import {runSoundboardOpusConversion} from '@app/api/guild/soundboard/SoundboardOpusConversion';
import {SoundboardRepository} from '@app/api/guild/soundboard/SoundboardRepository';
import {createGuild, getGuildChannels} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {TestMediaService} from '@app/api/test/TestMediaService';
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

/** A 16-bit mono 48 kHz PCM WAV of the given length, as the web app's trimmer uploads. */
function wav(seconds: number): Buffer {
	const dataBytes = Math.round(48_000 * seconds) * 2;
	const header = Buffer.alloc(44);
	header.write('RIFF', 0, 'latin1');
	header.writeUInt32LE(36 + dataBytes, 4);
	header.write('WAVEfmt ', 8, 'latin1');
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(48_000, 24);
	header.writeUInt32LE(96_000, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write('data', 36, 'latin1');
	header.writeUInt32LE(dataBytes, 40);
	return Buffer.concat([header, Buffer.alloc(dataBytes, 1)]);
}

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

	test('stores an uploaded WAV as Ogg Opus and serves it under an .ogg url', async () => {
		const sound = await createBuilder<SoundboardSoundResponse>(harness, owner.token)
			.post(`/guilds/${guild.id}/soundboard-sounds`)
			.body({name: 'airhorn', sound: wav(1).toString('base64')})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(sound.content_type).toBe('audio/ogg');
		expect(sound.duration_ms).toBe(1000);
		expect(sound.url).toMatch(new RegExp(`/soundboard-sounds/${guild.id}/[0-9a-f]{16}\\.ogg$`));
		const key = sound.url!.slice(sound.url!.indexOf('soundboard-sounds/'));
		const stored = await harness.storageService.readObject(Config.s3.buckets.cdn, key);
		expect(Buffer.from(stored).subarray(0, 4).toString('latin1')).toBe('OggS');
	});

	test('converts a stored WAV sound to Ogg Opus and rolls it back', async () => {
		const repository = new SoundboardRepository();
		const hash = '0123456789abcdef';
		const legacyKey = `soundboard-sounds/${guild.id}/${hash}.wav`;
		const original = wav(0.5);
		await harness.storageService.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: legacyKey,
			body: new Uint8Array(original),
			contentType: 'audio/wav',
		});
		await repository.upsertSound(
			new GuildSoundboardSound({
				guild_id: createGuildID(BigInt(guild.id)),
				sound_id: createSoundboardSoundID(1420000000000000777n),
				name: 'legacy',
				volume: 1,
				emoji_id: null,
				emoji_name: null,
				hash,
				extension: 'wav',
				content_type: 'audio/wav',
				duration_ms: 500,
				size_bytes: original.length,
				user_id: createUserID(BigInt(owner.userId)),
				available: true,
				created_at: new Date(),
				version: 1,
			}),
		);
		const bucket = Config.s3.buckets.cdn;
		const media = new TestMediaService(harness.storageService);
		const deps = {
			scanSounds: () => repository.scanAllSounds(2),
			getSound: repository.getSound.bind(repository),
			upsertSound: repository.upsertSound.bind(repository),
			readObject: (key: string) => harness.storageService.readObject(bucket, key),
			objectSize: async (key: string) =>
				(await harness.storageService.getObjectMetadata(bucket, key))?.contentLength ?? null,
			writeObject: (key: string, body: Uint8Array, contentType: string) =>
				harness.storageService.uploadObject({bucket, key, body, contentType}),
			encode: (bytes: Uint8Array) => encodeSoundboardAudioAsOpus(media, bytes),
		};
		const options = {mode: 'convert' as const, dryRun: false, guildIds: new Set([guild.id])};
		const report = await runSoundboardOpusConversion(deps, options, {info: () => {}});
		expect(report).toMatchObject({scanned: 1, changed: 1, failed: 0});

		const listed = await createBuilder<SoundboardSoundListResponse>(harness, owner.token)
			.get(`/guilds/${guild.id}/soundboard-sounds`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(listed.items[0]).toMatchObject({
			content_type: 'audio/ogg',
			url: `${Config.endpoints.media}/soundboard-sounds/${guild.id}/${hash}.ogg`,
		});
		expect(await harness.storageService.readObject(bucket, legacyKey)).toEqual(new Uint8Array(original));

		await runSoundboardOpusConversion(deps, {...options, mode: 'rollback'}, {info: () => {}});
		const restored = await createBuilder<SoundboardSoundListResponse>(harness, owner.token)
			.get(`/guilds/${guild.id}/soundboard-sounds`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(restored.items[0]).toMatchObject({
			content_type: 'audio/wav',
			url: `${Config.endpoints.media}/${legacyKey}`,
		});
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
			.body({sound_id: '1'})
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.USER_NOT_IN_VOICE)
			.execute();
		await createBuilder(harness, owner.token)
			.post(`/channels/${textChannel!.id}/send-soundboard-sound`)
			.body({sound_id: '1'})
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
	});
});
