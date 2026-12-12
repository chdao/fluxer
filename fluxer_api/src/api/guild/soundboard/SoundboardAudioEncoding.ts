// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import type {IMediaService} from '@app/api/infrastructure/IMediaService';
import {SOUNDBOARD_SOUND_EXT_TO_MIME, type SoundboardSoundExtension} from '@fluxer/constants/src/SoundboardConstants';

/**
 * Soundboard sounds are stored as Ogg Opus: clients upload uncompressed WAV (the web trimmer
 * encodes one), which the media proxy re-encodes at 48 kHz, 96 kb/s stereo or 64 kb/s mono.
 */
export const SOUNDBOARD_STORED_EXTENSION = 'ogg' satisfies SoundboardSoundExtension;
export const SOUNDBOARD_STORED_CONTENT_TYPE = SOUNDBOARD_SOUND_EXT_TO_MIME[SOUNDBOARD_STORED_EXTENSION];

/**
 * The storage hash of a sound: the first 16 hex digits of the md5 of the bytes as uploaded.
 * It names the object (`<hash>.<extension>`), so a sound converted from WAV keeps its hash and
 * its Ogg Opus object sits next to the original `<hash>.wav`.
 */
export function soundboardUploadHash(bytes: Uint8Array): string {
	return crypto.createHash('md5').update(bytes).digest('hex').slice(0, 16);
}

export interface SoundboardOpusAudio {
	bytes: Buffer;
	extension: typeof SOUNDBOARD_STORED_EXTENSION;
	contentType: string;
	channels: number;
}

const OPUS_HEAD = Buffer.from('OpusHead', 'latin1');
const OGG_CAPTURE_PATTERN = Buffer.from('OggS', 'latin1');

/** Whether the bytes are an Ogg stream whose first logical stream is Opus. */
export function isOggOpus(bytes: Uint8Array): boolean {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (!buffer.subarray(0, OGG_CAPTURE_PATTERN.length).equals(OGG_CAPTURE_PATTERN)) return false;
	// The identification header is the first packet, inside the first page (header + segment table).
	return buffer.subarray(0, 512).includes(OPUS_HEAD);
}

/** Re-encode audio as Ogg Opus through the media proxy, or null when it cannot be. */
export async function encodeSoundboardAudioAsOpus(
	mediaService: IMediaService,
	bytes: Uint8Array,
): Promise<SoundboardOpusAudio | null> {
	const transcoded = await mediaService.transcodeAudioToOpus(Buffer.from(bytes).toString('base64'));
	if (!transcoded || transcoded.bytes.length === 0) return null;
	return {
		bytes: Buffer.from(transcoded.bytes),
		extension: SOUNDBOARD_STORED_EXTENSION,
		contentType: SOUNDBOARD_STORED_CONTENT_TYPE,
		channels: transcoded.channels,
	};
}
