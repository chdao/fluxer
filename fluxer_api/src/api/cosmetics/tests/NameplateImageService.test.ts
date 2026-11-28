// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {Config} from '@app/api/Config';
import {
	encodeNameplateStill,
	NAMEPLATE_WEBP_QUALITY,
	NameplateImageService,
	nameplateStillKey,
	type PreparedNameplate,
} from '@app/api/cosmetics/NameplateImageService';
import type {
	IMediaService,
	MediaProxyMetadataRequest,
	MediaProxyMetadataResponse,
} from '@app/api/infrastructure/IMediaService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {bannedAvatarHashCache} from '@app/api/middleware/BannedAvatarHashCache';
import {fileShaCache} from '@app/api/middleware/FileShaCache';
import {
	NAMEPLATE_HEIGHT,
	NAMEPLATE_MAX_DURATION_MS,
	NAMEPLATE_MAX_FRAMES,
	NAMEPLATE_STORED_MAX_BYTES,
	NAMEPLATE_UPLOAD_MAX_SIZE,
	NAMEPLATE_WIDTH,
} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {ContentBlockedError} from '@fluxer/errors/src/domains/content/ContentBlockedError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {ExplicitContentCannotBeSentError} from '@fluxer/errors/src/domains/moderation/ExplicitContentCannotBeSentError';
import sharp from 'sharp';
import {afterEach, describe, expect, test, vi} from 'vitest';

const NAMEPLATE_ID = 1420000000000000001n;
const BIG_UPLOAD = 64 * 1024 * 1024;

type Rgb = readonly [number, number, number];

const RED: Rgb = [255, 0, 0];
const BLUE: Rgb = [0, 0, 255];

interface StubOptions {
	format?: string;
	nsfw?: boolean;
	/** What the proxy says about animation; by default, whether sharp sees more than one page. */
	animated?: boolean;
}

/** A media-proxy stand-in that reads the real format with sharp, as the proxy would, unless told to lie. */
function createMediaStub(options: StubOptions = {}) {
	const getMetadata = vi.fn(async (request: MediaProxyMetadataRequest): Promise<MediaProxyMetadataResponse | null> => {
		if (request.type !== 'base64') return null;
		const bytes = Buffer.from(request.base64, 'base64');
		let format = options.format;
		let animated = false;
		if (format === undefined) {
			try {
				const meta = await sharp(bytes, {animated: true}).metadata();
				format = meta.format === 'heif' ? 'avif' : (meta.format ?? 'unknown');
				animated = (meta.pages ?? 1) > 1;
			} catch {
				return null;
			}
		}
		return {
			format,
			content_type: `image/${format}`,
			content_hash: crypto.createHash('md5').update(bytes).digest('hex'),
			size: bytes.length,
			animated: options.animated ?? animated,
			nsfw: options.nsfw ?? false,
			nsfw_probability: options.nsfw ? 0.99 : 0.01,
		};
	});
	return {getMetadata};
}

function createHarness(options: StubOptions = {}) {
	const media = createMediaStub(options);
	const storage = {
		uploadObject: vi.fn(async (_params: {key: string}) => {}),
		deleteObject: vi.fn(async () => {}),
	};
	const service = new NameplateImageService(storage as unknown as IStorageService, media as unknown as IMediaService);
	return {service, media, storage};
}

function dataUri(bytes: Buffer, mime: string): string {
	return `data:${mime};base64,${bytes.toString('base64')}`;
}

function solidRaw(width: number, height: number, colour: Rgb): Buffer {
	const raw = Buffer.alloc(width * height * 3);
	for (let i = 0; i < width * height; i++) {
		raw[i * 3] = colour[0];
		raw[i * 3 + 1] = colour[1];
		raw[i * 3 + 2] = colour[2];
	}
	return raw;
}

async function solidPng(width: number, height: number, colour: Rgb = BLUE): Promise<Buffer> {
	return sharp(solidRaw(width, height, colour), {raw: {width, height, channels: 3}})
		.png()
		.toBuffer();
}

/** Frames of `width`×`height`, each a different shade (or noise), stacked for sharp's `pageHeight`. */
function framesRaw(width: number, height: number, frames: number, noise = false): Buffer {
	const raw = noise ? crypto.randomBytes(width * height * frames * 3) : Buffer.alloc(width * height * frames * 3);
	if (!noise) {
		for (let f = 0; f < frames; f++) {
			const shade = (f * 37) % 256;
			for (let i = 0; i < width * height; i++) {
				const o = (f * width * height + i) * 3;
				raw[o] = shade;
				raw[o + 1] = 120;
				raw[o + 2] = 255 - shade;
			}
		}
	}
	return raw;
}

async function animatedGif(width: number, height: number, frames: number, delayMs: number): Promise<Buffer> {
	return sharp(framesRaw(width, height, frames), {
		raw: {width, height: height * frames, channels: 3, pageHeight: height},
	})
		.gif({delay: Array(frames).fill(delayMs), loop: 0})
		.toBuffer();
}

async function animatedWebp(width: number, height: number, delays: Array<number>, noise = false): Promise<Buffer> {
	return sharp(framesRaw(width, height, delays.length, noise), {
		raw: {width, height: height * delays.length, channels: 3, pageHeight: height},
	})
		.webp({delay: delays, loop: 0, quality: noise ? 95 : 50})
		.toBuffer();
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(zlib.crc32(body));
	return Buffer.concat([length, body, crc]);
}

/**
 * A real animated PNG built by hand (sharp cannot write one): `frames` full-size RGB frames of `delayMs`
 * each, with `acTL`, `fcTL` and `fdAT` chunks. libvips reads only its default image.
 */
function animatedPng(width: number, height: number, frames: number, delayMs: number): Buffer {
	const raw = framesRaw(width, height, frames);
	const frameData = (f: number): Buffer => {
		const rows: Array<Buffer> = [];
		for (let y = 0; y < height; y++) {
			const start = (f * width * height + y * width) * 3;
			rows.push(Buffer.from([0]), raw.subarray(start, start + width * 3));
		}
		return zlib.deflateSync(Buffer.concat(rows));
	};
	const u32 = (...values: Array<number>): Buffer => {
		const out = Buffer.alloc(values.length * 4);
		values.forEach((value, i) => out.writeUInt32BE(value, i * 4));
		return out;
	};
	const ihdr = Buffer.concat([u32(width, height), Buffer.from([8, 2, 0, 0, 0])]);
	const chunks: Array<Buffer> = [pngChunk('IHDR', ihdr), pngChunk('acTL', u32(frames, 0))];
	let sequence = 0;
	for (let f = 0; f < frames; f++) {
		const delay = Buffer.alloc(4);
		delay.writeUInt16BE(delayMs, 0);
		delay.writeUInt16BE(1000, 2);
		chunks.push(pngChunk('fcTL', Buffer.concat([u32(sequence++, width, height, 0, 0), delay, Buffer.from([0, 0])])));
		chunks.push(
			f === 0 ? pngChunk('IDAT', frameData(f)) : pngChunk('fdAT', Buffer.concat([u32(sequence++), frameData(f)])),
		);
	}
	chunks.push(pngChunk('IEND', Buffer.alloc(0)));
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
}

async function expectValidationCode(promise: Promise<unknown>, code: string): Promise<void> {
	const error = await promise.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(InputValidationError);
	expect((error as InputValidationError).data).toMatchObject({errors: [{path: 'image', code}]});
}

async function pixelAt(bytes: Buffer, x: number, y: number): Promise<Rgb> {
	const {data, info} = await sharp(bytes).removeAlpha().raw().toBuffer({resolveWithObject: true});
	const o = (y * info.width + x) * info.channels;
	return [data[o], data[o + 1], data[o + 2]];
}

function isNear(actual: Rgb, expected: Rgb): boolean {
	return actual.every((value, i) => Math.abs(value - expected[i]) <= 40);
}

afterEach(() => {
	bannedAvatarHashCache.resetForTesting();
	fileShaCache.resetForTesting();
});

describe('NameplateImageService.prepare', () => {
	test('static_png_becomes_640x128_webp', async () => {
		const {service, media} = createHarness();
		const png = await sharp(solidRaw(1000, 300, BLUE), {raw: {width: 1000, height: 300, channels: 3}})
			.withExif({IFD0: {Copyright: 'someone', ImageDescription: 'secret'}})
			.withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>')
			.png()
			.toBuffer();
		expect((await sharp(png).metadata()).exif).toBeDefined();
		const prepared = await service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE);
		const meta = await sharp(prepared.bytes, {animated: true}).metadata();
		expect(meta.format).toBe('webp');
		expect(meta.width).toBe(NAMEPLATE_WIDTH);
		expect(meta.height).toBe(NAMEPLATE_HEIGHT);
		expect(meta.pages ?? 1).toBe(1);
		expect(meta.exif).toBeUndefined();
		expect(meta.xmp).toBeUndefined();
		expect(prepared.animated).toBe(false);
		expect(prepared.hash).toMatch(/^[0-9a-f]{8}$/);
		expect(prepared.hash).toBe(crypto.createHash('md5').update(prepared.bytes).digest('hex').slice(0, 8));
		expect(prepared.sizeBytes).toBe(prepared.bytes.length);
		expect(media.getMetadata).toHaveBeenCalledWith(expect.objectContaining({type: 'base64', nsfw: 'block'}));
	});

	test('an_animated_banner_gets_its_first_frame_as_a_stored_still', async () => {
		const {service} = createHarness();
		const gif = await animatedGif(640, 128, 3, 100);
		const prepared = await service.prepare(dataUri(gif, 'image/gif'), NAMEPLATE_UPLOAD_MAX_SIZE);
		expect(prepared.still).not.toBeNull();
		const meta = await sharp(prepared.still!, {animated: true}).metadata();
		expect(meta).toMatchObject({format: 'webp', width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT});
		expect(meta.pages ?? 1).toBe(1);
		// Made from the stored animation's first frame, exactly as the backfill makes it.
		expect(prepared.still!.equals(await encodeNameplateStill(prepared.bytes))).toBe(true);
		const firstFrame = await sharp(prepared.bytes, {animated: false}).webp({quality: 95}).toBuffer();
		expect(prepared.still!.equals(firstFrame)).toBe(true);
		// The hash and the moderation stay those of the animation.
		expect(prepared.hash).toBe(`a_${crypto.createHash('md5').update(prepared.bytes).digest('hex').slice(0, 8)}`);

		const png = await solidPng(640, 128);
		expect((await service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE)).still).toBeNull();
	});

	test('banners_are_encoded_at_quality_95', async () => {
		expect(NAMEPLATE_WEBP_QUALITY).toBe(95);
		const {service} = createHarness();
		// A dark, smooth gradient: where a lower quality shows blocking.
		const raw = Buffer.alloc(640 * 128 * 3);
		for (let x = 0; x < 640; x++) {
			for (let y = 0; y < 128; y++) {
				const i = (y * 640 + x) * 3;
				raw[i] = 5 + Math.floor(x / 40);
				raw[i + 1] = 8 + Math.floor(y / 16);
				raw[i + 2] = 20 + Math.floor((x + y) / 30);
			}
		}
		const png = await sharp(raw, {raw: {width: 640, height: 128, channels: 3}})
			.png()
			.toBuffer();
		const prepared = await service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE);
		const at = (quality: number) =>
			sharp(png)
				.resize(NAMEPLATE_WIDTH, NAMEPLATE_HEIGHT, {fit: 'cover', position: 'centre'})
				.webp({quality})
				.toBuffer();
		expect(prepared.bytes.equals(await at(95))).toBe(true);
		expect(prepared.bytes.equals(await at(85))).toBe(false);

		const gif = await animatedGif(640, 128, 3, 100);
		const animated = await service.prepare(dataUri(gif, 'image/gif'), NAMEPLATE_UPLOAD_MAX_SIZE);
		const expected = await sharp(gif, {animated: true})
			.resize(NAMEPLATE_WIDTH, NAMEPLATE_HEIGHT, {fit: 'cover', position: 'centre'})
			.webp({quality: 95, delay: [100, 100, 100], loop: 0})
			.toBuffer();
		expect(animated.bytes.equals(expected)).toBe(true);
	});

	test('animated_gif_stays_animated_webp', async () => {
		const {service} = createHarness();
		const gif = await animatedGif(400, 80, 10, 100);
		const prepared = await service.prepare(dataUri(gif, 'image/gif'), NAMEPLATE_UPLOAD_MAX_SIZE);
		const meta = await sharp(prepared.bytes, {animated: true}).metadata();
		expect(meta.format).toBe('webp');
		expect(meta.pages).toBe(10);
		expect(meta.width).toBe(NAMEPLATE_WIDTH);
		expect(meta.pageHeight).toBe(NAMEPLATE_HEIGHT);
		expect(meta.delay).toEqual(Array(10).fill(100));
		expect(prepared.animated).toBe(true);
		expect(prepared.hash).toMatch(/^a_[0-9a-f]{8}$/);
		expect(prepared.hash).toBe(`a_${crypto.createHash('md5').update(prepared.bytes).digest('hex').slice(0, 8)}`);
	});

	test('refuses_animated_apng', async () => {
		// libvips decodes an APNG as a one-page PNG, so it cannot become an animated WebP; storing its first
		// frame as a still would tell the uploader it worked. It is refused instead.
		const apng = animatedPng(400, 80, 10, 100);
		const sharpMeta = await sharp(apng, {animated: true}).metadata();
		expect(sharpMeta.format).toBe('png');
		expect(sharpMeta.pages ?? 1).toBe(1);
		const {service, storage} = createHarness();
		await expectValidationCode(
			service.prepare(dataUri(apng, 'image/apng'), NAMEPLATE_UPLOAD_MAX_SIZE),
			ValidationErrorCodes.INVALID_IMAGE_FORMAT,
		);
		expect(storage.uploadObject).not.toHaveBeenCalled();
		// The media proxy's word that it animates is enough, whatever the bytes look like to us.
		const png = await solidPng(640, 128);
		await expectValidationCode(
			createHarness({format: 'apng', animated: true}).service.prepare(
				dataUri(png, 'image/apng'),
				NAMEPLATE_UPLOAD_MAX_SIZE,
			),
			ValidationErrorCodes.INVALID_IMAGE_FORMAT,
		);
	});

	test('single_frame_apng_is_a_still', async () => {
		const {service} = createHarness();
		const prepared = await service.prepare(
			dataUri(animatedPng(400, 80, 1, 100), 'image/apng'),
			NAMEPLATE_UPLOAD_MAX_SIZE,
		);
		expect(prepared.animated).toBe(false);
		expect(prepared.hash).toMatch(/^[0-9a-f]{8}$/);
	});

	test('cover_crop_is_centred', async () => {
		const {service} = createHarness();
		const width = 1280;
		const height = 128;
		const raw = solidRaw(width, height, BLUE);
		for (let y = 0; y < height; y++) {
			for (let x = Math.floor(width / 3); x < Math.ceil((2 * width) / 3); x++) {
				const o = (y * width + x) * 3;
				raw[o] = RED[0];
				raw[o + 1] = RED[1];
				raw[o + 2] = RED[2];
			}
		}
		const png = await sharp(raw, {raw: {width, height, channels: 3}})
			.png()
			.toBuffer();
		const prepared = await service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE);
		expect(isNear(await pixelAt(prepared.bytes, NAMEPLATE_WIDTH / 2, NAMEPLATE_HEIGHT / 2), RED)).toBe(true);
		expect(isNear(await pixelAt(prepared.bytes, 2, NAMEPLATE_HEIGHT / 2), RED)).toBe(false);
		expect(isNear(await pixelAt(prepared.bytes, NAMEPLATE_WIDTH - 3, NAMEPLATE_HEIGHT / 2), RED)).toBe(false);
		expect(isNear(await pixelAt(prepared.bytes, 2, NAMEPLATE_HEIGHT / 2), BLUE)).toBe(true);
	});

	test('refuses_small_source', async () => {
		const {service} = createHarness();
		for (const [w, h] of [
			[319, 64],
			[320, 63],
		]) {
			const png = await solidPng(w, h);
			await expectValidationCode(
				service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE),
				ValidationErrorCodes.INVALID_IMAGE_FORMAT,
			);
		}
		const smallestGif = await animatedGif(320, 63, 2, 100);
		await expectValidationCode(
			service.prepare(dataUri(smallestGif, 'image/gif'), NAMEPLATE_UPLOAD_MAX_SIZE),
			ValidationErrorCodes.INVALID_IMAGE_FORMAT,
		);
		const exact = await service.prepare(dataUri(await solidPng(320, 64), 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE);
		expect(exact.animated).toBe(false);
	});

	test('refuses_avif_heic_jxl_svg', async () => {
		const svg = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="128"><rect width="640" height="128" fill="red"/></svg>',
		);
		const avif = await sharp(solidRaw(640, 128, BLUE), {raw: {width: 640, height: 128, channels: 3}})
			.avif()
			.toBuffer();
		const junk = crypto.randomBytes(512);
		const cases: Array<{bytes: Buffer; mime: string; format?: string}> = [
			{bytes: avif, mime: 'image/avif'},
			{bytes: svg, mime: 'image/svg+xml', format: 'svg'},
			{bytes: junk, mime: 'image/heic', format: 'heic'},
			{bytes: junk, mime: 'image/jxl', format: 'jxl'},
		];
		for (const {bytes, mime, format} of cases) {
			const {service} = createHarness({format});
			await expectValidationCode(
				service.prepare(dataUri(bytes, mime), NAMEPLATE_UPLOAD_MAX_SIZE),
				ValidationErrorCodes.INVALID_IMAGE_FORMAT,
			);
		}
		// The bytes decide, not the media proxy's word: an SVG or AVIF reported as PNG is still refused.
		for (const bytes of [svg, avif]) {
			const {service} = createHarness({format: 'png'});
			await expectValidationCode(
				service.prepare(dataUri(bytes, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE),
				ValidationErrorCodes.INVALID_IMAGE_FORMAT,
			);
		}
	});

	test('refuses_oversize_upload', async () => {
		const {service, media} = createHarness();
		const png = await solidPng(640, 128);
		await expectValidationCode(
			service.prepare(dataUri(png, 'image/png'), png.length - 1),
			ValidationErrorCodes.IMAGE_SIZE_EXCEEDS_LIMIT,
		);
		expect(media.getMetadata).not.toHaveBeenCalled();
		await expect(service.prepare(dataUri(png, 'image/png'), png.length)).resolves.toMatchObject({animated: false});
	});

	test('refuses_151_frames_and_8001_ms', async () => {
		const {service} = createHarness();
		const tooManyFrames = await animatedGif(320, 64, NAMEPLATE_MAX_FRAMES + 1, 20);
		await expectValidationCode(
			service.prepare(dataUri(tooManyFrames, 'image/gif'), BIG_UPLOAD),
			ValidationErrorCodes.NAMEPLATE_ANIMATION_TOO_LONG,
		);
		const tooLong = await animatedWebp(320, 64, [4000, NAMEPLATE_MAX_DURATION_MS - 4000 + 1]);
		await expectValidationCode(
			service.prepare(dataUri(tooLong, 'image/webp'), BIG_UPLOAD),
			ValidationErrorCodes.NAMEPLATE_ANIMATION_TOO_LONG,
		);
		// Zero delays play at 100 ms in browsers, so 81 of them last 8.1 s.
		const zeroDelays = await animatedWebp(320, 64, Array(81).fill(0));
		await expectValidationCode(
			service.prepare(dataUri(zeroDelays, 'image/webp'), BIG_UPLOAD),
			ValidationErrorCodes.NAMEPLATE_ANIMATION_TOO_LONG,
		);
		// At the limits it is accepted whole: never truncated.
		const atLimit = await animatedGif(320, 64, NAMEPLATE_MAX_FRAMES, 50);
		const prepared = await service.prepare(dataUri(atLimit, 'image/gif'), BIG_UPLOAD);
		const meta = await sharp(prepared.bytes, {animated: true}).metadata();
		expect(meta.pages).toBe(NAMEPLATE_MAX_FRAMES);
		const exactDuration = await animatedWebp(320, 64, [4000, 4000]);
		const exact = await service.prepare(dataUri(exactDuration, 'image/webp'), BIG_UPLOAD);
		expect((await sharp(exact.bytes, {animated: true}).metadata()).delay).toEqual([4000, 4000]);
	});

	test('refuses_too_large_after_conversion', async () => {
		const {service} = createHarness();
		// 100 noise frames of 50 ms: about 6 MiB at the banner quality, over the 5 MiB stored limit.
		const noise = await animatedWebp(640, 128, Array(100).fill(50), true);
		const error = await service.prepare(dataUri(noise, 'image/webp'), BIG_UPLOAD).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(InputValidationError);
		expect((error as InputValidationError).data).toMatchObject({
			errors: [{path: 'image', code: ValidationErrorCodes.NAMEPLATE_TOO_LARGE_AFTER_CONVERSION}],
		});
		expect(NAMEPLATE_STORED_MAX_BYTES).toBe(5_242_880);
	});

	test('nsfw_is_refused_at_upload', async () => {
		const {service, media} = createHarness({nsfw: true});
		const png = await solidPng(640, 128);
		await expect(service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE)).rejects.toBeInstanceOf(
			ExplicitContentCannotBeSentError,
		);
		expect(media.getMetadata).toHaveBeenCalledWith(expect.objectContaining({nsfw: 'block'}));
	});

	test('banned_hash_is_refused', async () => {
		const png = await solidPng(640, 128, [10, 20, 30]);
		const md5Short = crypto.createHash('md5').update(png).digest('hex').slice(0, 8);
		bannedAvatarHashCache.add(md5Short);
		await expect(
			createHarness().service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE),
		).rejects.toBeInstanceOf(ContentBlockedError);
		bannedAvatarHashCache.resetForTesting();

		// The stored banner's own hash is checked too.
		const prepared = await createHarness().service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE);
		bannedAvatarHashCache.add(prepared.hash);
		await expect(
			createHarness().service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE),
		).rejects.toBeInstanceOf(ContentBlockedError);
		bannedAvatarHashCache.resetForTesting();

		// And the sha256 file scan.
		fileShaCache.add(crypto.createHash('sha256').update(png).digest('hex'));
		await expect(
			createHarness().service.prepare(dataUri(png, 'image/png'), NAMEPLATE_UPLOAD_MAX_SIZE),
		).rejects.toBeInstanceOf(ContentBlockedError);
	});
});

describe('NameplateImageService storage', () => {
	const STILL: PreparedNameplate = {
		bytes: Buffer.from('still'),
		still: null,
		hash: '1f2e3d4c',
		animated: false,
		sizeBytes: 5,
	};
	const ANIMATED: PreparedNameplate = {
		bytes: Buffer.from('anim'),
		still: Buffer.from('frame one'),
		hash: 'a_9a8b7c6d',
		animated: true,
		sizeBytes: 4,
	};

	test('uploads to nameplates/{id}/{digest} in the CDN bucket', async () => {
		const {service, storage} = createHarness();
		await service.upload(NAMEPLATE_ID, STILL);
		await service.upload(NAMEPLATE_ID, ANIMATED);
		expect(storage.uploadObject).toHaveBeenNthCalledWith(1, {
			bucket: Config.s3.buckets.cdn,
			key: `nameplates/${NAMEPLATE_ID}/1f2e3d4c`,
			body: STILL.bytes,
			contentType: 'image/webp',
		});
		expect(storage.uploadObject).toHaveBeenNthCalledWith(2, {
			bucket: Config.s3.buckets.cdn,
			key: `nameplates/${NAMEPLATE_ID}/9a8b7c6d`,
			body: ANIMATED.bytes,
			contentType: 'image/webp',
		});
		// The animated banner's still, beside it under its own prefix; a still banner has none.
		expect(storage.uploadObject).toHaveBeenNthCalledWith(3, {
			bucket: Config.s3.buckets.cdn,
			key: `nameplate-stills/${NAMEPLATE_ID}/9a8b7c6d`,
			body: ANIMATED.still,
			contentType: 'image/webp',
		});
		expect(storage.uploadObject).toHaveBeenCalledTimes(3);
		expect(nameplateStillKey(NAMEPLATE_ID, 'a_9a8b7c6d')).toBe(`nameplate-stills/${NAMEPLATE_ID}/9a8b7c6d`);
	});

	test('a_still_that_cannot_be_stored_does_not_fail_the_upload', async () => {
		const {service, storage} = createHarness();
		storage.uploadObject.mockImplementation(async (params: {key: string}) => {
			if (params.key.startsWith('nameplate-stills/')) throw new Error('storage down');
		});
		await expect(service.upload(NAMEPLATE_ID, ANIMATED)).resolves.toBeUndefined();
	});

	test('deleteMedia removes the same key, with or without the a_ prefix', async () => {
		const {service, storage} = createHarness();
		await service.deleteMedia(NAMEPLATE_ID, 'a_9a8b7c6d');
		await service.deleteMedia(NAMEPLATE_ID, '1f2e3d4c');
		// The still first, then the animation: a still never outlives what it was made from.
		expect(storage.deleteObject.mock.calls).toEqual([
			[Config.s3.buckets.cdn, `nameplate-stills/${NAMEPLATE_ID}/9a8b7c6d`],
			[Config.s3.buckets.cdn, `nameplates/${NAMEPLATE_ID}/9a8b7c6d`],
			[Config.s3.buckets.cdn, `nameplate-stills/${NAMEPLATE_ID}/1f2e3d4c`],
			[Config.s3.buckets.cdn, `nameplates/${NAMEPLATE_ID}/1f2e3d4c`],
		]);
	});
});
