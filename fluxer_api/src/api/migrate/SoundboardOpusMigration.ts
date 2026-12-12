// SPDX-License-Identifier: AGPL-3.0-or-later

// `MigrateEntrypoint soundboard-opus`: wires the one-time soundboard Ogg Opus conversion
// (guild/soundboard/SoundboardOpusConversion.ts) to the configured database, object store and
// media proxy. Never run automatically.

import {parseArgs} from 'node:util';
import {Config} from '@app/api/Config';
import {setDatabaseQueryExecutor} from '@app/api/database/CassandraQueryExecution';
import {encodeSoundboardAudioAsOpus} from '@app/api/guild/soundboard/SoundboardAudioEncoding';
import {
	runSoundboardOpusConversion,
	type SoundboardOpusConversionOptions,
	type SoundboardOpusOutput,
	type SoundboardOpusReport,
} from '@app/api/guild/soundboard/SoundboardOpusConversion';
import {SoundboardRepository} from '@app/api/guild/soundboard/SoundboardRepository';
import {MediaService} from '@app/api/infrastructure/MediaService';
import {createStorageService} from '@app/api/infrastructure/StorageServiceFactory';
import {MigrationUsageError} from '@app/api/migrate/MigrationCli';

export const SOUNDBOARD_OPUS_USAGE = `usage: MigrateEntrypoint soundboard-opus [--dry-run] [--rollback] [--guild <id>]...

  Re-encodes every stored soundboard sound that is not Ogg as Ogg Opus, next to the original
  (same hash, .ogg), and points its row at the new object. Originals are never deleted.

  --dry-run   read and encode, but write nothing; reports what would change
  --rollback  point converted rows back at their original object (wav, mp3 or m4a)
  --guild     only this guild; repeat for several`;

export function parseSoundboardOpusArgs(args: ReadonlyArray<string>): SoundboardOpusConversionOptions {
	let values: {'dry-run'?: boolean; rollback?: boolean; guild?: Array<string>};
	try {
		({values} = parseArgs({
			args: [...args],
			strict: true,
			allowPositionals: false,
			options: {
				'dry-run': {type: 'boolean'},
				rollback: {type: 'boolean'},
				guild: {type: 'string', multiple: true},
			},
		}));
	} catch (error) {
		throw new MigrationUsageError(error instanceof Error ? error.message : String(error));
	}
	const guilds = values.guild ?? [];
	for (const guild of guilds) {
		if (!/^\d{1,20}$/.test(guild)) {
			throw new MigrationUsageError(`--guild must be a guild id, not ${JSON.stringify(guild)}`);
		}
	}
	return {
		mode: values.rollback ? 'rollback' : 'convert',
		dryRun: values['dry-run'] === true,
		guildIds: guilds.length > 0 ? new Set(guilds) : null,
	};
}

async function openDatabase(): Promise<() => Promise<void>> {
	if (Config.database.backend === 'postgres') {
		const [{PostgresKvQueryExecutor}, {getDefaultPostgresClient, initPostgres, shutdownPostgres}] = await Promise.all([
			import('@app/api/database/PostgresKvQueryExecutor'),
			import('@pkgs/postgres/src/Client'),
		]);
		await initPostgres(Config.postgres, () => {});
		setDatabaseQueryExecutor(new PostgresKvQueryExecutor(getDefaultPostgresClient()));
		return async () => {
			setDatabaseQueryExecutor(null);
			await shutdownPostgres();
		};
	}
	const {BACKGROUND_READ_TIMEOUT_MS, initCassandra, shutdownCassandra} = await import('@pkgs/cassandra/src/Client');
	await initCassandra({
		hosts: Config.cassandra.hosts.split(',').filter(Boolean),
		port: Config.cassandra.port,
		keyspace: Config.cassandra.keyspace,
		localDc: Config.cassandra.localDc,
		consistency: Config.cassandra.consistency,
		serialConsistency: Config.cassandra.serialConsistency,
		username: Config.cassandra.username || undefined,
		password: Config.cassandra.password || undefined,
		readTimeoutMs: BACKGROUND_READ_TIMEOUT_MS,
	});
	return shutdownCassandra;
}

export async function runSoundboardOpusMigration(
	options: SoundboardOpusConversionOptions,
	output: SoundboardOpusOutput,
): Promise<SoundboardOpusReport> {
	const closeDatabase = await openDatabase();
	try {
		const repository = new SoundboardRepository();
		const storage = createStorageService();
		const media = new MediaService();
		const bucket = Config.s3.buckets.cdn;
		output.info(
			`soundboard-opus: ${options.mode}${options.dryRun ? ' (dry run)' : ''}, bucket ${bucket}, ` +
				`${options.guildIds ? `guilds ${[...options.guildIds].join(', ')}` : 'all guilds'}`,
		);
		return await runSoundboardOpusConversion(
			{
				scanSounds: () => repository.scanAllSounds(),
				getSound: (guildId, soundId) => repository.getSound(guildId, soundId),
				upsertSound: (sound) => repository.upsertSound(sound),
				readObject: (key) => storage.readObject(bucket, key),
				objectSize: async (key) => (await storage.getObjectMetadata(bucket, key))?.contentLength ?? null,
				writeObject: (key, body, contentType) => storage.uploadObject({bucket, key, body, contentType}),
				encode: (bytes) => encodeSoundboardAudioAsOpus(media, bytes),
			},
			options,
			output,
		);
	} finally {
		await closeDatabase();
	}
}
