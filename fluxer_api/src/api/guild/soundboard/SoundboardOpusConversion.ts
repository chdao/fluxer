// SPDX-License-Identifier: AGPL-3.0-or-later

// One-time conversion of stored soundboard sounds to Ogg Opus, and its rollback. Run by hand
// through `MigrateEntrypoint soundboard-opus` (see .forgejo/DESIGN-soundboard-opus.md).
//
// Converting a sound writes `<hash>.ogg` next to its original `<hash>.<ext>` (same hash) and
// points the row at it. The original object is never deleted, so rolling back only points the
// row at the original again. Both directions are idempotent: a converted row is skipped by the
// conversion and an unconverted one by the rollback.

import type {GuildID, SoundboardSoundID} from '@app/api/BrandedTypes';
import {
	isOggOpus,
	SOUNDBOARD_STORED_CONTENT_TYPE,
	SOUNDBOARD_STORED_EXTENSION,
	type SoundboardOpusAudio,
} from '@app/api/guild/soundboard/SoundboardAudioEncoding';
import {soundboardSoundS3Key} from '@app/api/guild/soundboard/SoundboardMappers';
import {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {
	SOUNDBOARD_SOUND_EXT_TO_MIME,
	SOUNDBOARD_SOUND_EXTENSIONS,
	type SoundboardSoundExtension,
} from '@fluxer/constants/src/SoundboardConstants';

/** Extensions a pre-Opus sound may have been stored under, in the order rollback looks for them. */
const ORIGINAL_EXTENSIONS: ReadonlyArray<SoundboardSoundExtension> = SOUNDBOARD_SOUND_EXTENSIONS.filter(
	(extension) => extension !== SOUNDBOARD_STORED_EXTENSION,
);

export interface SoundboardOpusConversionDeps {
	scanSounds(): AsyncIterable<GuildSoundboardSound>;
	getSound(guildId: GuildID, soundId: SoundboardSoundID): Promise<GuildSoundboardSound | null>;
	upsertSound(sound: GuildSoundboardSound): Promise<unknown>;
	/** Reads a cdn-bucket object; rejects when it is missing. */
	readObject(key: string): Promise<Uint8Array>;
	/** The size of a cdn-bucket object, or null when it is missing. */
	objectSize(key: string): Promise<number | null>;
	writeObject(key: string, body: Uint8Array, contentType: string): Promise<void>;
	encode(bytes: Uint8Array): Promise<SoundboardOpusAudio | null>;
}

export interface SoundboardOpusConversionOptions {
	mode: 'convert' | 'rollback';
	dryRun: boolean;
	/** Only these guilds, or every guild when null. */
	guildIds: ReadonlySet<string> | null;
}

export type SoundboardOpusEntryAction =
	| 'converted'
	| 'would-convert'
	| 'rolled-back'
	| 'would-roll-back'
	| 'skipped'
	| 'failed';

export interface SoundboardOpusEntry {
	guild_id: string;
	sound_id: string;
	name: string;
	action: SoundboardOpusEntryAction;
	from: string;
	to: string | null;
	from_bytes: number;
	to_bytes: number | null;
	reason?: string;
}

export interface SoundboardOpusReport {
	mode: 'convert' | 'rollback';
	dry_run: boolean;
	scanned: number;
	changed: number;
	skipped: number;
	failed: number;
	bytes_before: number;
	bytes_after: number;
	entries: Array<SoundboardOpusEntry>;
}

export interface SoundboardOpusOutput {
	info(message: string): void;
}

function keyOf(sound: GuildSoundboardSound, extension: string = sound.extension): string {
	return soundboardSoundS3Key(sound.guildId, sound.hash, extension);
}

function baseEntry(sound: GuildSoundboardSound): Pick<SoundboardOpusEntry, 'guild_id' | 'sound_id' | 'name' | 'from'> {
	return {
		guild_id: sound.guildId.toString(),
		sound_id: sound.id.toString(),
		name: sound.name,
		from: keyOf(sound),
	};
}

/**
 * Re-reads the row and writes the new storage fields onto it, unless it changed or vanished since
 * it was scanned (an edit, a delete, or a concurrent run); returns the reason it did not.
 */
async function rewriteRow(
	deps: SoundboardOpusConversionDeps,
	scanned: GuildSoundboardSound,
	fields: {extension: string; content_type: string; size_bytes: number},
): Promise<string | null> {
	const current = await deps.getSound(scanned.guildId, scanned.id);
	if (!current) return 'deleted during the run';
	if (current.version !== scanned.version || current.hash !== scanned.hash || current.extension !== scanned.extension) {
		return 'changed during the run';
	}
	await deps.upsertSound(
		new GuildSoundboardSound({
			...current.toRow(),
			...fields,
			version: current.version + 1,
		}),
	);
	return null;
}

async function convertSound(
	deps: SoundboardOpusConversionDeps,
	sound: GuildSoundboardSound,
	dryRun: boolean,
): Promise<SoundboardOpusEntry> {
	const base = baseEntry(sound);
	const skip = (reason: string): SoundboardOpusEntry => ({
		...base,
		action: 'skipped',
		to: null,
		from_bytes: sound.sizeBytes,
		to_bytes: null,
		reason,
	});
	if (sound.extension === SOUNDBOARD_STORED_EXTENSION) {
		// Ogg is already the target container. An Ogg Vorbis upload would need a new key to keep
		// its original, so it is reported rather than converted.
		const bytes = await deps.readObject(base.from).catch(() => null);
		if (bytes && !isOggOpus(bytes)) return skip('stored as Ogg but not Opus; left as is');
		return skip('already Ogg Opus');
	}
	const fail = (reason: string): SoundboardOpusEntry => ({...skip(reason), action: 'failed'});
	let source: Uint8Array;
	try {
		source = await deps.readObject(base.from);
	} catch (error) {
		return fail(`could not read ${base.from}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const opus = await deps.encode(source).catch(() => null);
	if (!opus) return fail('the media proxy could not encode it as Ogg Opus');
	const to = keyOf(sound, SOUNDBOARD_STORED_EXTENSION);
	const converted: SoundboardOpusEntry = {
		...base,
		action: dryRun ? 'would-convert' : 'converted',
		to,
		from_bytes: source.byteLength,
		to_bytes: opus.bytes.byteLength,
	};
	if (dryRun) return converted;
	await deps.writeObject(to, opus.bytes, SOUNDBOARD_STORED_CONTENT_TYPE);
	const notWritten = await rewriteRow(deps, sound, {
		extension: SOUNDBOARD_STORED_EXTENSION,
		content_type: SOUNDBOARD_STORED_CONTENT_TYPE,
		size_bytes: opus.bytes.byteLength,
	});
	return notWritten ? skip(notWritten) : converted;
}

async function rollBackSound(
	deps: SoundboardOpusConversionDeps,
	sound: GuildSoundboardSound,
	dryRun: boolean,
): Promise<SoundboardOpusEntry> {
	const base = baseEntry(sound);
	const skip = (reason: string): SoundboardOpusEntry => ({
		...base,
		action: 'skipped',
		to: null,
		from_bytes: sound.sizeBytes,
		to_bytes: null,
		reason,
	});
	if (sound.extension !== SOUNDBOARD_STORED_EXTENSION) return skip(`not Ogg (${sound.extension})`);
	for (const extension of ORIGINAL_EXTENSIONS) {
		const to = keyOf(sound, extension);
		const size = await deps.objectSize(to);
		if (size === null) continue;
		const entry: SoundboardOpusEntry = {
			...base,
			action: dryRun ? 'would-roll-back' : 'rolled-back',
			to,
			from_bytes: sound.sizeBytes,
			to_bytes: size,
		};
		if (dryRun) return entry;
		const notWritten = await rewriteRow(deps, sound, {
			extension,
			content_type: SOUNDBOARD_SOUND_EXT_TO_MIME[extension],
			size_bytes: size,
		});
		return notWritten ? skip(notWritten) : entry;
	}
	return skip('no original object next to it (uploaded as Opus)');
}

export async function runSoundboardOpusConversion(
	deps: SoundboardOpusConversionDeps,
	options: SoundboardOpusConversionOptions,
	output: SoundboardOpusOutput,
): Promise<SoundboardOpusReport> {
	const report: SoundboardOpusReport = {
		mode: options.mode,
		dry_run: options.dryRun,
		scanned: 0,
		changed: 0,
		skipped: 0,
		failed: 0,
		bytes_before: 0,
		bytes_after: 0,
		entries: [],
	};
	for await (const sound of deps.scanSounds()) {
		if (options.guildIds && !options.guildIds.has(sound.guildId.toString())) continue;
		report.scanned += 1;
		const entry =
			options.mode === 'convert'
				? await convertSound(deps, sound, options.dryRun)
				: await rollBackSound(deps, sound, options.dryRun);
		report.entries.push(entry);
		if (entry.action === 'skipped') {
			report.skipped += 1;
		} else if (entry.action === 'failed') {
			report.failed += 1;
		} else {
			report.changed += 1;
			report.bytes_before += entry.from_bytes;
			report.bytes_after += entry.to_bytes ?? 0;
		}
		output.info(
			`${entry.action} ${entry.guild_id}/${entry.sound_id} ${JSON.stringify(entry.name)}: ${entry.from}` +
				(entry.to ? ` -> ${entry.to} (${entry.from_bytes} -> ${entry.to_bytes} bytes)` : '') +
				(entry.reason ? ` (${entry.reason})` : ''),
		);
	}
	return report;
}
