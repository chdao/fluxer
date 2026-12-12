// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import {createGuildID, createSoundboardSoundID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import type {GuildAuditLogService} from '@app/api/guild/GuildAuditLogService';
import {ContentHelpers} from '@app/api/guild/services/content/ContentHelpers';
import type {ExpressionAssetPurger} from '@app/api/guild/services/content/ExpressionAssetPurger';
import type {SoundboardRepository} from '@app/api/guild/soundboard/SoundboardRepository';
import {SoundboardService} from '@app/api/guild/soundboard/SoundboardService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {IMediaService} from '@app/api/infrastructure/IMediaService';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {
	MAX_GUILD_SOUNDBOARD_SOUNDS,
	SOUNDBOARD_DEFAULT_SOUNDS,
	SOUNDBOARD_SOUND_MAX_BYTES,
	SOUNDBOARD_SOUND_MAX_DURATION_MS,
} from '@fluxer/constants/src/SoundboardConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {MaxGuildSoundboardSoundsError} from '@fluxer/errors/src/domains/guild/MaxGuildSoundboardSoundsError';
import {UnknownGuildSoundboardSoundError} from '@fluxer/errors/src/domains/guild/UnknownGuildSoundboardSoundError';
import {describe, expect, test, vi} from 'vitest';

const GUILD_ID = createGuildID(1420000000000000001n);
const CREATOR_ID = createUserID(1420000000000000100n);
const OTHER_USER_ID = createUserID(1420000000000000101n);
const NEW_SOUND_ID = 1420000000000000900n;
const AUDIO_BYTES = Buffer.from('fake audio bytes');
const AUDIO_BASE64 = AUDIO_BYTES.toString('base64');
const OPUS_BYTES = new Uint8Array(Buffer.from('OggS fake opus'));
const AUDIO_HASH = crypto.createHash('md5').update(AUDIO_BYTES).digest('hex').slice(0, 16);

let nextSoundId = 1420000000000000500n;

function makeSound(overrides: {hash?: string; userId?: UserID; guildId?: GuildID} = {}): GuildSoundboardSound {
	nextSoundId += 1n;
	return new GuildSoundboardSound({
		guild_id: overrides.guildId ?? GUILD_ID,
		sound_id: createSoundboardSoundID(nextSoundId),
		name: 'boop',
		volume: 1,
		emoji_id: null,
		emoji_name: null,
		hash: overrides.hash ?? 'aaaaaaaaaaaaaaaa',
		extension: 'mp3',
		content_type: 'audio/mpeg',
		duration_ms: 1000,
		size_bytes: 1024,
		user_id: overrides.userId ?? CREATOR_ID,
		available: true,
		created_at: new Date('2026-10-01T00:00:00Z'),
		version: 1,
	});
}

interface HarnessOptions {
	sounds?: Array<GuildSoundboardSound>;
	grantedPermissions?: bigint;
	format?: string | null;
	durationSeconds?: number | null;
	opus?: Uint8Array | null;
}

function createHarness(options: HarnessOptions = {}) {
	const sounds = [...(options.sounds ?? [])];
	const granted = options.grantedPermissions ?? Permissions.CREATE_EXPRESSIONS | Permissions.MANAGE_EXPRESSIONS;
	const repository = {
		listSounds: vi.fn(async () => [...sounds]),
		getSound: vi.fn(async (_guildId: GuildID, soundId: bigint) => sounds.find((sound) => sound.id === soundId) ?? null),
		upsertSound: vi.fn(async (sound: GuildSoundboardSound) => sound),
		deleteSound: vi.fn(async () => {}),
		deleteAllSounds: vi.fn(async () => {}),
	};
	const gateway = {
		getGuildData: vi.fn(async () => ({features: []})),
		checkPermission: vi.fn(async ({permission}: {permission: bigint}) => (granted & permission) === permission),
		dispatchGuild: vi.fn(async () => {}),
	};
	const storage = {
		uploadObject: vi.fn(async () => {}),
		deleteObject: vi.fn(async () => {}),
	};
	const media = {
		getMetadata: vi.fn(async () =>
			options.format === null
				? null
				: {
						format: options.format ?? 'mp3',
						content_type: options.format === 'png' ? 'image/png' : 'audio/mpeg',
						content_hash: 'x',
						size: 16,
						nsfw: false,
					},
		),
		getAudioDurationSeconds: vi.fn(async () => (options.durationSeconds === undefined ? 1.5 : options.durationSeconds)),
		transcodeAudioToOpus: vi.fn(async () => {
			const bytes = options.opus === undefined ? OPUS_BYTES : options.opus;
			return bytes ? {bytes, channels: 2, durationSeconds: 1.5} : null;
		}),
	};
	const auditLog = {
		record: vi.fn(async () => {}),
		computeChanges: vi.fn(() => []),
	};
	const purger = {purgeSoundboardSound: vi.fn(async () => {})};
	const service = new SoundboardService(
		repository as unknown as SoundboardRepository,
		gateway as unknown as IGatewayService,
		storage as unknown as IStorageService,
		media as unknown as IMediaService,
		{generate: async () => NEW_SOUND_ID} as unknown as ISnowflakeService,
		new ContentHelpers(gateway as unknown as IGatewayService, auditLog as unknown as GuildAuditLogService),
		purger as unknown as ExpressionAssetPurger,
		{getConfigSnapshot: () => null} as unknown as LimitConfigService,
	);
	return {service, repository, gateway, storage, media, auditLog, purger};
}

async function expectValidationCode(promise: Promise<unknown>, code: string): Promise<void> {
	const error = await promise.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(InputValidationError);
	expect((error as InputValidationError).data).toMatchObject({errors: [{path: 'sound', code}]});
}

describe('SoundboardService', () => {
	test('lists the default sounds without guild, uploader, or url', () => {
		const {service} = createHarness();
		const defaults = service.listDefaultSounds();
		expect(defaults).toHaveLength(SOUNDBOARD_DEFAULT_SOUNDS.length);
		for (const sound of defaults) {
			expect(sound).toMatchObject({guild_id: null, user_id: null, url: null, available: true, volume: 1});
		}
		expect(defaults.map((sound) => sound.sound_id)).toEqual(SOUNDBOARD_DEFAULT_SOUNDS.map((sound) => sound.sound_id));
	});

	test('creates a sound, uploads it under the guild prefix, and announces it', async () => {
		const {service, storage, repository, gateway, auditLog} = createHarness();
		const created = await service.createSound({
			userId: CREATOR_ID,
			guildId: GUILD_ID,
			name: 'boop',
			sound: `data:audio/mpeg;base64,${AUDIO_BASE64}`,
			volume: 0.25,
			emojiName: '🔊',
		});
		expect(created).toMatchObject({
			sound_id: NEW_SOUND_ID.toString(),
			guild_id: GUILD_ID.toString(),
			name: 'boop',
			volume: 0.25,
			emoji_id: null,
			emoji_name: '🔊',
			user_id: CREATOR_ID.toString(),
			available: true,
			duration_ms: 1500,
			content_type: 'audio/ogg',
		});
		const [[upload]] = storage.uploadObject.mock.calls as unknown as Array<
			[{bucket: string; key: string; body: Uint8Array; contentType: string}]
		>;
		expect(upload.bucket).toBe(Config.s3.buckets.cdn);
		expect(upload.key).toBe(`soundboard-sounds/${GUILD_ID}/${AUDIO_HASH}.ogg`);
		expect(Buffer.from(upload.body)).toEqual(Buffer.from(OPUS_BYTES));
		expect(upload.contentType).toBe('audio/ogg');
		const [[row]] = repository.upsertSound.mock.calls as unknown as Array<[GuildSoundboardSound]>;
		expect(row).toMatchObject({extension: 'ogg', contentType: 'audio/ogg', sizeBytes: OPUS_BYTES.length});
		expect(created.url).toBe(`${Config.endpoints.media}/${upload.key}`);
		expect(repository.upsertSound).toHaveBeenCalledOnce();
		expect(gateway.dispatchGuild).toHaveBeenCalledWith({
			guildId: GUILD_ID,
			event: 'GUILD_SOUNDBOARD_SOUND_CREATE',
			data: created,
		});
		expect(auditLog.record).toHaveBeenCalledWith(
			expect.objectContaining({action: AuditLogActionType.SOUNDBOARD_SOUND_CREATE, targetId: NEW_SOUND_ID}),
		);
	});

	test('encodes the validated upload as Ogg Opus through the media proxy', async () => {
		const {service, media} = createHarness();
		await service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: AUDIO_BASE64});
		expect(media.transcodeAudioToOpus).toHaveBeenCalledWith(AUDIO_BASE64);
		expect(media.getAudioDurationSeconds.mock.invocationCallOrder[0]).toBeLessThan(
			media.transcodeAudioToOpus.mock.invocationCallOrder[0]!,
		);
	});

	test('stores the upload as it came when the media proxy cannot encode Opus', async () => {
		const {service, storage} = createHarness({opus: null});
		const created = await service.createSound({
			userId: CREATOR_ID,
			guildId: GUILD_ID,
			name: 'boop',
			sound: AUDIO_BASE64,
		});
		const [[upload]] = storage.uploadObject.mock.calls as unknown as Array<[{key: string; body: Uint8Array}]>;
		expect(upload.key).toBe(`soundboard-sounds/${GUILD_ID}/${AUDIO_HASH}.mp3`);
		expect(Buffer.from(upload.body)).toEqual(AUDIO_BYTES);
		expect(created.content_type).toBe('audio/mpeg');
	});

	test('does not encode audio that fails validation', async () => {
		const {service, media} = createHarness({durationSeconds: SOUNDBOARD_SOUND_MAX_DURATION_MS / 1000 + 1});
		await expectValidationCode(
			service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: AUDIO_BASE64}),
			ValidationErrorCodes.SOUNDBOARD_SOUND_DURATION_OUT_OF_RANGE,
		);
		expect(media.transcodeAudioToOpus).not.toHaveBeenCalled();
	});

	test('requires CREATE_EXPRESSIONS to create a sound', async () => {
		const {service, storage} = createHarness({grantedPermissions: 0n});
		await expect(
			service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: AUDIO_BASE64}),
		).rejects.toBeInstanceOf(MissingPermissionsError);
		expect(storage.uploadObject).not.toHaveBeenCalled();
	});

	test('enforces the per-guild sound limit', async () => {
		const sounds = Array.from({length: MAX_GUILD_SOUNDBOARD_SOUNDS}, () => makeSound());
		const {service, storage} = createHarness({sounds});
		await expect(
			service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: AUDIO_BASE64}),
		).rejects.toBeInstanceOf(MaxGuildSoundboardSoundsError);
		expect(storage.uploadObject).not.toHaveBeenCalled();
	});

	test.each([
		['too short', 0.05],
		['too long', SOUNDBOARD_SOUND_MAX_DURATION_MS / 1000 + 0.1],
	])('rejects audio that is %s', async (_label, durationSeconds) => {
		const {service, storage} = createHarness({durationSeconds});
		await expectValidationCode(
			service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: AUDIO_BASE64}),
			ValidationErrorCodes.SOUNDBOARD_SOUND_DURATION_OUT_OF_RANGE,
		);
		expect(storage.uploadObject).not.toHaveBeenCalled();
	});

	test('rejects audio the media service cannot read or that is not a supported format', async () => {
		for (const format of [null, 'png']) {
			const {service} = createHarness({format});
			await expectValidationCode(
				service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: AUDIO_BASE64}),
				ValidationErrorCodes.SOUNDBOARD_SOUND_INVALID_FORMAT,
			);
		}
	});

	test('rejects audio over the size limit before probing it', async () => {
		const {service, media} = createHarness();
		const oversized = Buffer.alloc(SOUNDBOARD_SOUND_MAX_BYTES + 1).toString('base64');
		await expectValidationCode(
			service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: oversized}),
			ValidationErrorCodes.SOUNDBOARD_SOUND_SIZE_EXCEEDS_LIMIT,
		);
		expect(media.getMetadata).not.toHaveBeenCalled();
	});

	test('rolls back the upload when the row cannot be written', async () => {
		const {service, storage, repository, gateway} = createHarness();
		repository.upsertSound.mockRejectedValueOnce(new Error('cassandra down'));
		await expect(
			service.createSound({userId: CREATOR_ID, guildId: GUILD_ID, name: 'boop', sound: AUDIO_BASE64}),
		).rejects.toThrow('cassandra down');
		const [[upload]] = storage.uploadObject.mock.calls as unknown as Array<[{key: string}]>;
		expect(storage.deleteObject).toHaveBeenCalledWith(Config.s3.buckets.cdn, upload.key);
		expect(gateway.dispatchGuild).not.toHaveBeenCalled();
	});

	test('lets the creator edit with CREATE_EXPRESSIONS', async () => {
		const sound = makeSound();
		const {service, gateway} = createHarness({sounds: [sound], grantedPermissions: Permissions.CREATE_EXPRESSIONS});
		const updated = await service.updateSound({
			userId: CREATOR_ID,
			guildId: GUILD_ID,
			soundId: sound.id,
			name: 'beep',
			emojiName: '🎺',
		});
		expect(updated).toMatchObject({name: 'beep', emoji_name: '🎺', volume: 1});
		expect(gateway.checkPermission).toHaveBeenCalledWith(
			expect.objectContaining({permission: Permissions.CREATE_EXPRESSIONS}),
		);
		expect(gateway.dispatchGuild).toHaveBeenCalledWith(
			expect.objectContaining({event: 'GUILD_SOUNDBOARD_SOUND_UPDATE', data: updated}),
		);
	});

	test('requires MANAGE_EXPRESSIONS to edit or delete someone else’s sound', async () => {
		const sound = makeSound();
		const {service, repository} = createHarness({
			sounds: [sound],
			grantedPermissions: Permissions.CREATE_EXPRESSIONS,
		});
		await expect(
			service.updateSound({userId: OTHER_USER_ID, guildId: GUILD_ID, soundId: sound.id, name: 'beep'}),
		).rejects.toBeInstanceOf(MissingPermissionsError);
		await expect(
			service.deleteSound({userId: OTHER_USER_ID, guildId: GUILD_ID, soundId: sound.id}),
		).rejects.toBeInstanceOf(MissingPermissionsError);
		expect(repository.upsertSound).not.toHaveBeenCalled();
		expect(repository.deleteSound).not.toHaveBeenCalled();
	});

	test('rejects edits to unknown sounds', async () => {
		const {service} = createHarness();
		await expect(
			service.updateSound({
				userId: CREATOR_ID,
				guildId: GUILD_ID,
				soundId: createSoundboardSoundID(1n),
				name: 'beep',
			}),
		).rejects.toBeInstanceOf(UnknownGuildSoundboardSoundError);
	});

	test('deletes a sound, purges its audio, and announces the removal', async () => {
		const sound = makeSound({hash: 'bbbbbbbbbbbbbbbb'});
		const {service, repository, purger, gateway, auditLog} = createHarness({sounds: [sound, makeSound()]});
		await service.deleteSound({userId: OTHER_USER_ID, guildId: GUILD_ID, soundId: sound.id});
		expect(repository.deleteSound).toHaveBeenCalledWith(GUILD_ID, sound.id);
		expect(purger.purgeSoundboardSound).toHaveBeenCalledWith({
			guildId: GUILD_ID.toString(),
			hash: 'bbbbbbbbbbbbbbbb',
			extension: 'mp3',
		});
		expect(gateway.dispatchGuild).toHaveBeenCalledWith({
			guildId: GUILD_ID,
			event: 'GUILD_SOUNDBOARD_SOUND_DELETE',
			data: {guild_id: GUILD_ID.toString(), sound_id: sound.id.toString()},
		});
		expect(auditLog.record).toHaveBeenCalledWith(
			expect.objectContaining({action: AuditLogActionType.SOUNDBOARD_SOUND_DELETE, targetId: sound.id}),
		);
	});

	test('keeps audio that another sound in the guild still uses', async () => {
		const sound = makeSound({hash: 'cccccccccccccccc'});
		const twin = makeSound({hash: 'cccccccccccccccc'});
		const {service, purger} = createHarness({sounds: [sound, twin]});
		await service.deleteSound({userId: CREATOR_ID, guildId: GUILD_ID, soundId: sound.id});
		expect(purger.purgeSoundboardSound).not.toHaveBeenCalled();
	});

	test('purges every sound of a deleted guild once per audio file', async () => {
		const sounds = [makeSound({hash: 'dddddddddddddddd'}), makeSound({hash: 'dddddddddddddddd'}), makeSound()];
		const {service, repository, purger} = createHarness({sounds});
		await service.purgeGuildSounds(GUILD_ID);
		expect(repository.deleteAllSounds).toHaveBeenCalledWith(GUILD_ID);
		expect(purger.purgeSoundboardSound).toHaveBeenCalledTimes(2);
	});
});
