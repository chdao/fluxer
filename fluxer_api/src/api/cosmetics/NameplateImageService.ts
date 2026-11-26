// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import {Config} from '@app/api/Config';
import {stripAnimationPrefix} from '@app/api/infrastructure/AssetEntitlementUtils';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import type {IMediaService} from '@app/api/infrastructure/IMediaService';
import {decodeValidatedImage} from '@app/api/infrastructure/ImageUploadValidation';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {bannedAvatarHashCache} from '@app/api/middleware/BannedAvatarHashCache';
import {formatAssetUploadExtensions} from '@fluxer/constants/src/AssetFormatPolicy';
import {
	NAMEPLATE_HEIGHT,
	NAMEPLATE_MAX_DURATION_MS,
	NAMEPLATE_MAX_FRAMES,
	NAMEPLATE_MIN_SOURCE,
	NAMEPLATE_STORED_MAX_BYTES,
	NAMEPLATE_WIDTH,
} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {ContentBlockedError} from '@fluxer/errors/src/domains/content/ContentBlockedError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {ExplicitContentCannotBeSentError} from '@fluxer/errors/src/domains/moderation/ExplicitContentCannotBeSentError';
import sharp from 'sharp';

/** A banner ready to store: exactly 640×128 WebP, metadata stripped. */
export interface PreparedNameplate {
	bytes: Buffer;
	/** `md5[0..8]` of `bytes`, `a_`-prefixed when animated. */
	hash: string;
	animated: boolean;
	sizeBytes: number;
}

const ERROR_PATH = 'image';
const STORAGE_PREFIX = 'nameplates';
const STATIC_WEBP_QUALITY = 85;
/** What sharp itself must recognise in the bytes; APNG decodes as `png`. AVIF (`heif`), SVG and the rest are refused. */
const DECODABLE_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'gif']);
/** Browsers play frame delays at or under 10 ms as 100 ms; the duration limit counts what viewers see. */
const MIN_PLAYED_DELAY_MS = 10;
const DEFAULT_PLAYED_DELAY_MS = 100;

function playedDelay(delayMs: number | undefined): number {
	return delayMs !== undefined && delayMs > MIN_PLAYED_DELAY_MS ? delayMs : DEFAULT_PLAYED_DELAY_MS;
}

function invalidFormat(): InputValidationError {
	return InputValidationError.fromCode(ERROR_PATH, ValidationErrorCodes.INVALID_IMAGE_FORMAT, {
		supportedExtensions: formatAssetUploadExtensions('nameplate', {labelStyle: 'extension'}),
	});
}

const PNG_SIGNATURE_BYTES = 8;
/** Chunk length, type and CRC around each PNG chunk's data. */
const PNG_CHUNK_OVERHEAD = 12;

/**
 * Whether a PNG carries an APNG animation control chunk (`acTL`, which must precede the first `IDAT`)
 * announcing more than one frame. libvips reads only an APNG's default image, so sharp cannot see this.
 */
function pngAnnouncesAnimation(bytes: Buffer): boolean {
	let offset = PNG_SIGNATURE_BYTES;
	while (offset + PNG_CHUNK_OVERHEAD <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const type = bytes.toString('latin1', offset + 4, offset + 8);
		if (type === 'IDAT' || type === 'IEND') return false;
		if (type === 'acTL') {
			return length >= 4 && offset + 12 <= bytes.length && bytes.readUInt32BE(offset + 8) > 1;
		}
		offset += PNG_CHUNK_OVERHEAD + length;
	}
	return false;
}

function md5Short(bytes: Uint8Array): string {
	return crypto.createHash('md5').update(bytes).digest('hex').slice(0, 8);
}

function storageKey(nameplateId: bigint, hash: string): string {
	return `${STORAGE_PREFIX}/${nameplateId}/${stripAnimationPrefix(hash)}`;
}

export class NameplateImageService {
	constructor(
		private readonly storageService: IStorageService,
		private readonly mediaService: IMediaService,
	) {}

	/**
	 * Validates an uploaded banner (data URI) and normalises it to a 640×128 WebP, animated when the source
	 * animates. Refuses rather than truncates: too small, wrong format, NSFW, banned, too long an animation, or
	 * too large once converted.
	 */
	async prepare(dataUri: string, maxUploadBytes: number): Promise<PreparedNameplate> {
		const {imageBuffer, metadata} = await decodeValidatedImage(this.mediaService, {
			base64Image: dataUri,
			errorPath: ERROR_PATH,
			kind: 'nameplate',
			maxSize: maxUploadBytes,
		});
		if (metadata.nsfw) {
			throw new ExplicitContentCannotBeSentError(metadata.nsfw_probability ?? 0);
		}
		const source = Buffer.from(imageBuffer);
		this.refuseBanned(source);

		const sourceMeta = await sharp(source, {animated: true})
			.metadata()
			.catch(() => {
				throw invalidFormat();
			});
		if (!sourceMeta.format || !DECODABLE_FORMATS.has(sourceMeta.format)) {
			throw invalidFormat();
		}
		const frames = Math.max(1, sourceMeta.pages ?? 1);
		// An animated APNG reaches sharp as its first frame alone. Storing that still would tell the uploader
		// the animation worked, so it is refused (spec 5.2: animated sources stay animated or are refused).
		if (frames === 1 && sourceMeta.format === 'png' && (metadata.animated === true || pngAnnouncesAnimation(source))) {
			throw invalidFormat();
		}
		const width = sourceMeta.width ?? 0;
		const height = sourceMeta.pageHeight ?? (sourceMeta.height ?? 0) / frames;
		if (width < NAMEPLATE_MIN_SOURCE.width || height < NAMEPLATE_MIN_SOURCE.height) {
			throw invalidFormat();
		}

		const animated = frames > 1;
		let delays: Array<number> = [];
		if (animated) {
			delays = Array.from({length: frames}, (_, i) => playedDelay(sourceMeta.delay?.[i]));
			const durationMs = delays.reduce((sum, delay) => sum + delay, 0);
			if (frames > NAMEPLATE_MAX_FRAMES || durationMs > NAMEPLATE_MAX_DURATION_MS) {
				throw InputValidationError.fromCode(ERROR_PATH, ValidationErrorCodes.NAMEPLATE_ANIMATION_TOO_LONG, {
					max_frames: NAMEPLATE_MAX_FRAMES,
					max_seconds: NAMEPLATE_MAX_DURATION_MS / 1000,
				});
			}
		}

		let bytes: Buffer;
		try {
			const pipeline = sharp(source, {animated}).resize(NAMEPLATE_WIDTH, NAMEPLATE_HEIGHT, {
				fit: 'cover',
				position: 'centre',
			});
			bytes = await (animated
				? pipeline.webp({quality: STATIC_WEBP_QUALITY, delay: delays, loop: 0})
				: pipeline.webp({quality: STATIC_WEBP_QUALITY})
			).toBuffer();
		} catch {
			throw invalidFormat();
		}
		if (bytes.length > NAMEPLATE_STORED_MAX_BYTES) {
			throw InputValidationError.fromCode(ERROR_PATH, ValidationErrorCodes.NAMEPLATE_TOO_LARGE_AFTER_CONVERSION, {
				max_bytes: NAMEPLATE_STORED_MAX_BYTES,
			});
		}
		this.refuseBanned(bytes);
		const digest = md5Short(bytes);
		return {bytes, hash: animated ? `a_${digest}` : digest, animated, sizeBytes: bytes.length};
	}

	/** Stores a prepared banner at `nameplates/{id}/{digest}` in the CDN bucket. */
	async upload(nameplateId: bigint, prepared: PreparedNameplate): Promise<void> {
		await this.storageService.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: storageKey(nameplateId, prepared.hash),
			body: prepared.bytes,
			contentType: 'image/webp',
		});
	}

	/** Removes a stored banner; `hash` may carry the `a_` prefix. */
	async deleteMedia(nameplateId: bigint, hash: string): Promise<void> {
		await this.storageService.deleteObject(Config.s3.buckets.cdn, storageKey(nameplateId, hash));
	}

	/** Banned avatar hashes (`md5[0..8]`) and the sha256 file blocklist, as avatars and emojis use. */
	private refuseBanned(bytes: Buffer): void {
		if (bannedAvatarHashCache.isBanned(md5Short(bytes))) {
			throw new ContentBlockedError();
		}
		contentModerationService.scanFileBuffer(bytes, {
			userId: null,
			guildId: null,
			channelId: null,
			messageId: null,
			surface: 'nameplate',
		});
	}
}
