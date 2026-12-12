// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createSoundboardSoundID, createUserID, type GuildID} from '@app/api/BrandedTypes';
import type {SoundboardOpusAudio} from '@app/api/guild/soundboard/SoundboardAudioEncoding';
import {
	runSoundboardOpusConversion,
	type SoundboardOpusConversionDeps,
	type SoundboardOpusConversionOptions,
} from '@app/api/guild/soundboard/SoundboardOpusConversion';
import {MigrationUsageError} from '@app/api/migrate/MigrationCli';
import {parseSoundboardOpusArgs} from '@app/api/migrate/SoundboardOpusMigration';
import {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {describe, expect, test, vi} from 'vitest';

const GUILD_A = createGuildID(1420000000000000001n);
const GUILD_B = createGuildID(1420000000000000002n);
const WAV_BYTES = new Uint8Array(Buffer.from('RIFF....WAVEfmt fake wav body that is fairly long'));
const OPUS_BYTES = Buffer.from('OggS\0\x02....OpusHead fake');

let nextId = 1420000000000000500n;

function wavSound(overrides: {guildId?: GuildID; hash?: string; extension?: string} = {}): GuildSoundboardSound {
	nextId += 1n;
	const extension = overrides.extension ?? 'wav';
	return new GuildSoundboardSound({
		guild_id: overrides.guildId ?? GUILD_A,
		sound_id: createSoundboardSoundID(nextId),
		name: `sound ${nextId}`,
		volume: 0.5,
		emoji_id: null,
		emoji_name: '🔊',
		hash: overrides.hash ?? nextId.toString(16).padStart(16, '0').slice(-16),
		extension,
		content_type: extension === 'ogg' ? 'audio/ogg' : 'audio/wav',
		duration_ms: 1200,
		size_bytes: WAV_BYTES.length,
		user_id: createUserID(1420000000000000100n),
		available: true,
		created_at: new Date('2026-11-01T00:00:00Z'),
		version: 3,
	});
}

function keyOf(sound: GuildSoundboardSound, extension = sound.extension): string {
	return `soundboard-sounds/${sound.guildId}/${sound.hash}.${extension}`;
}

/** An in-memory database table and cdn bucket behind the conversion's dependencies. */
function createWorld(sounds: Array<GuildSoundboardSound>, objects: Record<string, Uint8Array> = {}) {
	const rows = new Map(sounds.map((sound) => [sound.id, sound]));
	const bucket = new Map<string, {body: Uint8Array; contentType: string}>(
		Object.entries(objects).map(([key, body]) => [key, {body, contentType: 'audio/wav'}]),
	);
	for (const sound of sounds) {
		if (!(keyOf(sound) in objects)) bucket.set(keyOf(sound), {body: WAV_BYTES, contentType: sound.contentType});
	}
	const encode = vi.fn(
		async (_bytes: Uint8Array): Promise<SoundboardOpusAudio | null> => ({
			bytes: OPUS_BYTES,
			extension: 'ogg',
			contentType: 'audio/ogg',
			channels: 2,
		}),
	);
	const deps = {
		scanSounds: async function* () {
			for (const sound of [...rows.values()]) yield sound;
		},
		getSound: vi.fn(async (_guildId: GuildID, soundId: bigint) => rows.get(soundId as never) ?? null),
		upsertSound: vi.fn(async (sound: GuildSoundboardSound) => {
			rows.set(sound.id, sound);
		}),
		readObject: vi.fn(async (key: string) => {
			const object = bucket.get(key);
			if (!object) throw new Error('NoSuchKey');
			return object.body;
		}),
		objectSize: vi.fn(async (key: string) => bucket.get(key)?.body.length ?? null),
		writeObject: vi.fn(async (key: string, body: Uint8Array, contentType: string) => {
			bucket.set(key, {body, contentType});
		}),
		encode,
	} satisfies SoundboardOpusConversionDeps;
	return {rows, bucket, deps, encode};
}

const output = {info: () => {}};
const convert: SoundboardOpusConversionOptions = {mode: 'convert', dryRun: false, guildIds: null};
const rollback: SoundboardOpusConversionOptions = {mode: 'rollback', dryRun: false, guildIds: null};

describe('soundboard Opus conversion', () => {
	test('converts a WAV sound next to its original and points the row at it', async () => {
		const sound = wavSound();
		const {rows, bucket, deps} = createWorld([sound]);
		const report = await runSoundboardOpusConversion(deps, convert, output);

		expect(report).toMatchObject({scanned: 1, changed: 1, skipped: 0, failed: 0});
		expect(report.bytes_before).toBe(WAV_BYTES.length);
		expect(report.bytes_after).toBe(OPUS_BYTES.length);
		expect(bucket.get(keyOf(sound, 'ogg'))).toEqual({body: OPUS_BYTES, contentType: 'audio/ogg'});
		expect(bucket.get(keyOf(sound, 'wav'))?.body).toBe(WAV_BYTES);
		const row = rows.get(sound.id)!;
		expect(row).toMatchObject({
			hash: sound.hash,
			extension: 'ogg',
			contentType: 'audio/ogg',
			sizeBytes: OPUS_BYTES.length,
			version: sound.version + 1,
			name: sound.name,
			volume: sound.volume,
			emojiName: sound.emojiName,
			durationMs: sound.durationMs,
		});
	});

	test('a dry run encodes but writes nothing', async () => {
		const sound = wavSound();
		const {rows, deps, encode} = createWorld([sound]);
		const report = await runSoundboardOpusConversion(deps, {...convert, dryRun: true}, output);

		expect(report.entries).toEqual([
			expect.objectContaining({action: 'would-convert', to: keyOf(sound, 'ogg'), to_bytes: OPUS_BYTES.length}),
		]);
		expect(encode).toHaveBeenCalledOnce();
		expect(deps.writeObject).not.toHaveBeenCalled();
		expect(deps.upsertSound).not.toHaveBeenCalled();
		expect(rows.get(sound.id)).toBe(sound);
	});

	test('is idempotent: a second run skips converted sounds', async () => {
		const {deps, encode} = createWorld([wavSound(), wavSound()]);
		await runSoundboardOpusConversion(deps, convert, output);
		const second = await runSoundboardOpusConversion(deps, convert, output);

		expect(second).toMatchObject({scanned: 2, changed: 0, skipped: 2, failed: 0});
		expect(second.entries.map((entry) => entry.reason)).toEqual(['already Ogg Opus', 'already Ogg Opus']);
		expect(encode).toHaveBeenCalledTimes(2);
	});

	test('reports an Ogg Vorbis sound without touching it', async () => {
		const vorbis = wavSound({extension: 'ogg'});
		const {deps} = createWorld([vorbis], {[keyOf(vorbis)]: new Uint8Array(Buffer.from('OggS\0\x02...\x01vorbis'))});
		const report = await runSoundboardOpusConversion(deps, convert, output);

		expect(report.entries[0]).toMatchObject({action: 'skipped', reason: 'stored as Ogg but not Opus; left as is'});
		expect(deps.upsertSound).not.toHaveBeenCalled();
	});

	test('records a failure and carries on when a sound cannot be read or encoded', async () => {
		const missing = wavSound();
		const undecodable = wavSound();
		const fine = wavSound();
		const garbage = new Uint8Array(Buffer.from('not audio'));
		const {deps, bucket, encode} = createWorld([missing, undecodable, fine], {[keyOf(undecodable)]: garbage});
		bucket.delete(keyOf(missing));
		encode.mockImplementation(async (bytes) =>
			bytes === garbage ? null : {bytes: OPUS_BYTES, extension: 'ogg', contentType: 'audio/ogg', channels: 1},
		);
		const report = await runSoundboardOpusConversion(deps, convert, output);

		expect(report).toMatchObject({scanned: 3, changed: 1, failed: 2});
		expect(report.entries.map((entry) => entry.action)).toEqual(['failed', 'failed', 'converted']);
		expect(report.entries[0]!.reason).toContain('could not read');
		expect(report.entries[1]!.reason).toBe('the media proxy could not encode it as Ogg Opus');
	});

	test('leaves a row alone when it changed while it was being encoded', async () => {
		const sound = wavSound();
		const {rows, deps} = createWorld([sound]);
		deps.writeObject.mockImplementationOnce(async () => {
			rows.set(sound.id, new GuildSoundboardSound({...sound.toRow(), name: 'renamed', version: sound.version + 1}));
		});
		const report = await runSoundboardOpusConversion(deps, convert, output);

		expect(report.entries[0]).toMatchObject({action: 'skipped', reason: 'changed during the run'});
		expect(rows.get(sound.id)).toMatchObject({name: 'renamed', extension: 'wav'});
	});

	test('only converts the requested guilds', async () => {
		const inA = wavSound({guildId: GUILD_A});
		const inB = wavSound({guildId: GUILD_B});
		const {rows, deps} = createWorld([inA, inB]);
		const report = await runSoundboardOpusConversion(
			deps,
			{...convert, guildIds: new Set([GUILD_B.toString()])},
			output,
		);

		expect(report.scanned).toBe(1);
		expect(rows.get(inA.id)!.extension).toBe('wav');
		expect(rows.get(inB.id)!.extension).toBe('ogg');
	});

	test('rollback points converted rows back at the kept original', async () => {
		const sound = wavSound();
		const {rows, bucket, deps} = createWorld([sound]);
		await runSoundboardOpusConversion(deps, convert, output);
		const report = await runSoundboardOpusConversion(deps, rollback, output);

		expect(report).toMatchObject({changed: 1, failed: 0});
		expect(rows.get(sound.id)).toMatchObject({
			hash: sound.hash,
			extension: 'wav',
			contentType: 'audio/wav',
			sizeBytes: WAV_BYTES.length,
			version: sound.version + 2,
		});
		// Nothing is deleted either way: converting again reuses the Ogg object.
		expect(bucket.has(keyOf(sound, 'ogg'))).toBe(true);
		const again = await runSoundboardOpusConversion(deps, rollback, output);
		expect(again).toMatchObject({changed: 0, skipped: 1});
	});

	test('rollback skips sounds uploaded as Opus, which have no original', async () => {
		const native = wavSound({extension: 'ogg'});
		const {deps} = createWorld([native], {[keyOf(native)]: OPUS_BYTES});
		const dry = await runSoundboardOpusConversion(deps, {...rollback, dryRun: true}, output);
		expect(dry.entries[0]).toMatchObject({
			action: 'skipped',
			reason: 'no original object next to it (uploaded as Opus)',
		});
		const report = await runSoundboardOpusConversion(deps, rollback, output);
		expect(report.changed).toBe(0);
		expect(deps.upsertSound).not.toHaveBeenCalled();
	});

	test('a dry-run rollback writes nothing', async () => {
		const sound = wavSound();
		const {rows, deps} = createWorld([sound]);
		await runSoundboardOpusConversion(deps, convert, output);
		deps.upsertSound.mockClear();
		const report = await runSoundboardOpusConversion(deps, {...rollback, dryRun: true}, output);

		expect(report.entries[0]).toMatchObject({action: 'would-roll-back', to: keyOf(sound, 'wav')});
		expect(deps.upsertSound).not.toHaveBeenCalled();
		expect(rows.get(sound.id)!.extension).toBe('ogg');
	});
});

describe('soundboard-opus arguments', () => {
	test('defaults to a full conversion', () => {
		expect(parseSoundboardOpusArgs([])).toEqual({mode: 'convert', dryRun: false, guildIds: null});
	});

	test('reads dry run, rollback and repeated guilds', () => {
		expect(parseSoundboardOpusArgs(['--dry-run', '--rollback', '--guild', '1', '--guild', '22'])).toEqual({
			mode: 'rollback',
			dryRun: true,
			guildIds: new Set(['1', '22']),
		});
	});

	test('rejects unknown flags and malformed guild ids', () => {
		expect(() => parseSoundboardOpusArgs(['--delete-originals'])).toThrow(MigrationUsageError);
		expect(() => parseSoundboardOpusArgs(['--guild', 'abc'])).toThrow(MigrationUsageError);
	});
});
