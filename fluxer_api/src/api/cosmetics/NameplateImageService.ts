// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import type {UserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {stripAnimationPrefix} from '@app/api/infrastructure/AssetEntitlementUtils';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import type {IMediaService} from '@app/api/infrastructure/IMediaService';
import {decodeValidatedImage} from '@app/api/infrastructure/ImageUploadValidation';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {Logger} from '@app/api/Logger';
import {bannedAvatarHashCache} from '@app/api/middleware/BannedAvatarHashCache';
import {formatAssetUploadExtensions} from '@fluxer/constants/src/AssetFormatPolicy';
import {
	NAMEPLATE_HEIGHT,
	NAMEPLATE_MAX_DURATION_MS,
	NAMEPLATE_MAX_FRAMES,
	NAMEPLATE_MAX_SOURCE_FRAME_PIXELS,
	NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS,
	NAMEPLATE_MIN_SOURCE,
	NAMEPLATE_STORED_MAX_BYTES,
	NAMEPLATE_WIDTH,
} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {ContentBlockedError} from '@fluxer/errors/src/domains/content/ContentBlockedError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {ServiceUnavailableError} from '@fluxer/errors/src/domains/core/ServiceUnavailableError';
import {ExplicitContentCannotBeSentError} from '@fluxer/errors/src/domains/moderation/ExplicitContentCannotBeSentError';
import sharp from 'sharp';

/**
 * Who uploads a personal banner (personal banners spec 5.2): the moderation logs name the uploader on the
 * `personal_nameplate` surface. A community or instance banner passes none.
 */
export interface NameplateModeration {
	userId: UserID;
	surface: 'personal_nameplate';
}

/** A banner ready to store: exactly 640x128 WebP, metadata stripped. */
export interface PreparedNameplate {
	bytes: Buffer;
	/**
	 * An animated banner's first frame as a still 640x128 WebP (`encodeNameplateStill` of `bytes`), stored beside the
	 * animation so the media proxy serves the still URL as a plain read. Null for a still banner.
	 */
	still: Buffer | null;
	/** `md5[0..8]` of `bytes`, `a_`-prefixed when animated. */
	hash: string;
	animated: boolean;
	sizeBytes: number;
}

const ERROR_PATH = 'image';
const STORAGE_PREFIX = 'nameplates';
/**
 * The WebP quality of every stored banner, still or animated: 95, so the smooth gradients of dark skies keep no
 * visible blocking (85 showed it). Banners only; nothing else uses this constant.
 */
export const NAMEPLATE_WEBP_QUALITY = 95;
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

/**
 * Banner encodes (the only full decode of an uploaded banner in this process) run at most this many at a time
 * per API process. Up to `NAMEPLATE_ENCODE_QUEUE_MAX` more wait their turn, each at most
 * `NAMEPLATE_ENCODE_QUEUE_WAIT_MS`; beyond that an upload is answered 503 with `Retry-After`.
 */
export const NAMEPLATE_ENCODE_CONCURRENCY = 2;
export const NAMEPLATE_ENCODE_QUEUE_MAX = 8;
export const NAMEPLATE_ENCODE_QUEUE_WAIT_MS = 15_000;
const ENCODE_RETRY_AFTER_SECONDS = 5;

function encoderBusy(): ServiceUnavailableError {
	return new ServiceUnavailableError({headers: {'Retry-After': String(ENCODE_RETRY_AFTER_SECONDS)}});
}

/** A counting semaphore with a bounded queue: the encoder slots of this process. */
class EncodeSlots {
	private active = 0;
	private readonly waiting: Array<() => void> = [];

	/** Encodes running and waiting now. */
	load(): {active: number; waiting: number} {
		return {active: this.active, waiting: this.waiting.length};
	}

	async run<T>(task: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			return await task();
		} finally {
			this.release();
		}
	}

	private async acquire(): Promise<void> {
		if (this.active < NAMEPLATE_ENCODE_CONCURRENCY) {
			this.active++;
			return;
		}
		if (this.waiting.length >= NAMEPLATE_ENCODE_QUEUE_MAX) throw encoderBusy();
		await new Promise<void>((resolve, reject) => {
			const grant = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				const index = this.waiting.indexOf(grant);
				if (index >= 0) this.waiting.splice(index, 1);
				reject(encoderBusy());
			}, NAMEPLATE_ENCODE_QUEUE_WAIT_MS);
			this.waiting.push(grant);
		});
	}

	private release(): void {
		const next = this.waiting.shift();
		// The slot passes straight to the next waiter, so `active` stays the same.
		if (next) next();
		else this.active--;
	}
}

const encodeSlots = new EncodeSlots();

/** Banner encodes running and waiting in this process (tests). */
export function nameplateEncodeLoadForTesting(): {active: number; waiting: number} {
	return encodeSlots.load();
}

function sourceTooLarge(): InputValidationError {
	return InputValidationError.fromCode(ERROR_PATH, ValidationErrorCodes.NAMEPLATE_SOURCE_TOO_LARGE, {
		max_megapixels: Math.floor(NAMEPLATE_MAX_SOURCE_FRAME_PIXELS / 100_000) / 10,
		max_total_megapixels: Math.floor(NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS / 100_000) / 10,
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

/**
 * Where an animated banner's stored still lives: `nameplate-stills/{id}/{digest}`, the animation's id and digest
 * under a prefix of its own. The media proxy has no route for this prefix, so it is never a public URL of its own:
 * it is read only for today's still URL `nameplates/{id}/{digest}.webp`, and only while the animation itself is
 * stored. No code lists or deletes `nameplates/` by prefix, and none lists this one.
 */
export const NAMEPLATE_STILL_PREFIX = 'nameplate-stills';

export function nameplateStillKey(nameplateId: bigint, hash: string): string {
	return `${NAMEPLATE_STILL_PREFIX}/${nameplateId}/${stripAnimationPrefix(hash)}`;
}

/**
 * The first frame of a stored (or just encoded) animated banner, as a still 640x128 WebP at the banner quality.
 * One code path for uploads and for the stills backfill. sharp reads page 0 only, so the decode is one frame.
 */
export async function encodeNameplateStill(animation: Buffer): Promise<Buffer> {
	const still = await sharp(animation, {animated: false, limitInputPixels: NAMEPLATE_WIDTH * NAMEPLATE_HEIGHT})
		.webp({quality: NAMEPLATE_WEBP_QUALITY})
		.toBuffer({resolveWithObject: true});
	if (still.info.width !== NAMEPLATE_WIDTH || still.info.height !== NAMEPLATE_HEIGHT) {
		throw new Error('a stored banner is not 640x128');
	}
	return still.data;
}

export class NameplateImageService {
	constructor(
		private readonly storageService: IStorageService,
		private readonly mediaService: IMediaService,
	) {}

	/**
	 * Validates an uploaded banner (data URI) and normalises it to a 640x128 WebP, animated when the source
	 * animates. Refuses rather than truncates: too small, too many pixels (checked from the header, before any
	 * decode), wrong format, NSFW, banned, too long an animation, or too large once converted. At most
	 * `NAMEPLATE_ENCODE_CONCURRENCY` encodes run at once in this process; a long queue is a retryable 503.
	 * Personal banners share those slots and pass `moderation`, so the file scan names their uploader.
	 */
	async prepare(dataUri: string, maxUploadBytes: number, moderation?: NameplateModeration): Promise<PreparedNameplate> {
		const {imageBuffer, metadata} = await decodeValidatedImage(this.mediaService, {
			base64Image: dataUri,
			errorPath: ERROR_PATH,
			kind: 'nameplate',
			maxSize: maxUploadBytes,
			nsfw: 'block',
		});
		if (metadata.nsfw) {
			throw new ExplicitContentCannotBeSentError(metadata.nsfw_probability ?? 0);
		}
		const source = Buffer.from(imageBuffer);
		this.refuseBanned(source, moderation);

		// Header only: no pixel is decoded here, so sharp's own pixel limit is lifted and ours applies below.
		const sourceMeta = await sharp(source, {animated: true, limitInputPixels: false})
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
		// Before any decode: a source a few bytes long can declare billions of pixels.
		if (
			width * height > NAMEPLATE_MAX_SOURCE_FRAME_PIXELS ||
			width * height * frames > NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS
		) {
			throw sourceTooLarge();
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

		const bytes = await encodeSlots.run(async () => {
			try {
				// sharp counts every frame of an animated input against `limitInputPixels`.
				const pipeline = sharp(source, {
					animated,
					limitInputPixels: animated ? NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS : NAMEPLATE_MAX_SOURCE_FRAME_PIXELS,
				}).resize(NAMEPLATE_WIDTH, NAMEPLATE_HEIGHT, {
					fit: 'cover',
					position: 'centre',
				});
				return await (animated
					? pipeline.webp({quality: NAMEPLATE_WEBP_QUALITY, delay: delays, loop: 0})
					: pipeline.webp({quality: NAMEPLATE_WEBP_QUALITY})
				).toBuffer();
			} catch {
				throw invalidFormat();
			}
		});
		if (bytes.length > NAMEPLATE_STORED_MAX_BYTES) {
			throw InputValidationError.fromCode(ERROR_PATH, ValidationErrorCodes.NAMEPLATE_TOO_LARGE_AFTER_CONVERSION, {
				max_bytes: NAMEPLATE_STORED_MAX_BYTES,
			});
		}
		this.refuseBanned(bytes, moderation);
		const digest = md5Short(bytes);
		// Derived from the checked animation, never uploaded: the moderation above stays keyed on the animation.
		const still = animated
			? await encodeSlots.run(() =>
					encodeNameplateStill(bytes).catch(() => {
						throw invalidFormat();
					}),
				)
			: null;
		return {bytes, still, hash: animated ? `a_${digest}` : digest, animated, sizeBytes: bytes.length};
	}

	/**
	 * Stores a prepared banner at `nameplates/{id}/{digest}` in the CDN bucket, then an animated one's still at
	 * `nameplateStillKey`. A still that cannot be stored is logged and left out: the proxy then makes the still from
	 * the animation as before, and every deletion removes a still whether or not it exists.
	 */
	async upload(nameplateId: bigint, prepared: PreparedNameplate): Promise<void> {
		await this.storageService.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: storageKey(nameplateId, prepared.hash),
			body: prepared.bytes,
			contentType: 'image/webp',
		});
		if (prepared.still) {
			await this.storeStill(nameplateId, prepared.hash, prepared.still).catch((error: unknown) => {
				Logger.warn({error, nameplateId: nameplateId.toString()}, 'Could not store a name banner still');
			});
		}
	}

	/** Stores an animated banner's still beside its animation (the upload and the backfill). */
	async storeStill(nameplateId: bigint, hash: string, still: Buffer): Promise<void> {
		await this.storageService.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: nameplateStillKey(nameplateId, hash),
			body: still,
			contentType: 'image/webp',
		});
	}

	/**
	 * Removes a stored banner; `hash` may carry the `a_` prefix. The still goes first: should the animation's
	 * deletion then fail, the retry finds the still already gone, and a still never outlives its animation.
	 */
	async deleteMedia(nameplateId: bigint, hash: string): Promise<void> {
		await this.storageService.deleteObject(Config.s3.buckets.cdn, nameplateStillKey(nameplateId, hash));
		await this.storageService.deleteObject(Config.s3.buckets.cdn, storageKey(nameplateId, hash));
	}

	/** Banned avatar hashes (`md5[0..8]`) and the sha256 file blocklist, as avatars and emojis use. */
	private refuseBanned(bytes: Buffer, moderation?: NameplateModeration): void {
		if (bannedAvatarHashCache.isBanned(md5Short(bytes))) {
			throw new ContentBlockedError();
		}
		contentModerationService.scanFileBuffer(bytes, {
			userId: moderation?.userId ?? null,
			guildId: null,
			channelId: null,
			messageId: null,
			surface: moderation?.surface ?? 'nameplate',
		});
	}
}
