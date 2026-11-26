// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
	NAMEPLATE_ENCODE_CONCURRENCY,
	NAMEPLATE_ENCODE_QUEUE_MAX,
	NameplateImageService,
	nameplateEncodeLoadForTesting,
} from '@app/api/cosmetics/NameplateImageService';
import type {IMediaService, MediaProxyMetadataResponse} from '@app/api/infrastructure/IMediaService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {
	NAMEPLATE_MAX_SOURCE_FRAME_PIXELS,
	NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS,
} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {ServiceUnavailableError} from '@fluxer/errors/src/domains/core/ServiceUnavailableError';
import sharp from 'sharp';
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

/**
 * What the service asks of sharp while recording: each header read (`metadata`) and each pixel decode
 * (`toBuffer`), with the input's pixel limit. Spied on sharp's prototype, which every instance shares.
 */
const recorder = {
	active: false,
	calls: [] as Array<{kind: 'metadata' | 'decode'; limitInputPixels: unknown}>,
	/** While set, a pixel decode waits for it: lets a test hold encodes in flight. */
	gate: null as Promise<void> | null,
	inFlight: 0,
	maxInFlight: 0,
};

type SharpInstance = ReturnType<typeof sharp> & {options: {input: {limitInputPixels: unknown}}};

function recordSharp() {
	const proto = (sharp as unknown as {prototype: SharpInstance}).prototype;
	const metadata = proto.metadata;
	const toBuffer = proto.toBuffer as (...args: Array<unknown>) => Promise<unknown>;
	vi.spyOn(proto, 'metadata').mockImplementation(function (this: SharpInstance, ...args: Array<unknown>) {
		if (recorder.active) recorder.calls.push({kind: 'metadata', limitInputPixels: this.options.input.limitInputPixels});
		return (metadata as (...a: Array<unknown>) => ReturnType<typeof metadata>).apply(this, args);
	});
	vi.spyOn(proto, 'toBuffer').mockImplementation(async function (this: SharpInstance, ...args: Array<unknown>) {
		if (!recorder.active) return toBuffer.apply(this, args);
		recorder.calls.push({kind: 'decode', limitInputPixels: this.options.input.limitInputPixels});
		recorder.inFlight++;
		recorder.maxInFlight = Math.max(recorder.maxInFlight, recorder.inFlight);
		try {
			if (recorder.gate) await recorder.gate;
			return await toBuffer.apply(this, args);
		} finally {
			recorder.inFlight--;
		}
	} as never);
}

const BIG_UPLOAD = 64 * 1024 * 1024;

function createService(format: string, animated: boolean) {
	const media = {
		getMetadata: vi.fn(
			async (request: {base64: string}): Promise<MediaProxyMetadataResponse> => ({
				format,
				content_type: `image/${format}`,
				content_hash: crypto.createHash('md5').update(Buffer.from(request.base64, 'base64')).digest('hex'),
				size: Buffer.byteLength(request.base64, 'base64'),
				animated,
				nsfw: false,
				nsfw_probability: 0.01,
			}),
		),
	};
	const storage = {uploadObject: vi.fn(async () => {}), deleteObject: vi.fn(async () => {})};
	return new NameplateImageService(storage as unknown as IStorageService, media as unknown as IMediaService);
}

function dataUri(bytes: Buffer, mime: string): string {
	return `data:${mime};base64,${bytes.toString('base64')}`;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(zlib.crc32(body) >>> 0);
	return Buffer.concat([length, body, crc]);
}

/** A PNG of a few hundred bytes whose header declares `width`×`height` RGB pixels: a decompression bomb's shape. */
function bombPng(width: number, height: number): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk('IHDR', header),
		pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(256))),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

/**
 * A GIF whose logical screen is `width`×`height` with `frames` frames of one pixel each, 50 ms apiece. Tiny on
 * disk, but every frame decodes to the full screen size.
 */
function manyFrameGif(width: number, height: number, frames: number): Buffer {
	const screen = Buffer.alloc(7);
	screen.writeUInt16LE(width, 0);
	screen.writeUInt16LE(height, 2);
	screen[4] = 0x80;
	const loop = Buffer.concat([
		Buffer.from([0x21, 0xff, 0x0b]),
		Buffer.from('NETSCAPE2.0', 'latin1'),
		Buffer.from([3, 1, 0, 0, 0]),
	]);
	const frame = Buffer.from([0x21, 0xf9, 4, 0, 5, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0]);
	return Buffer.concat([
		Buffer.from('GIF89a', 'latin1'),
		screen,
		Buffer.from([0, 0, 0, 255, 255, 255]),
		loop,
		...Array.from({length: frames}, () => frame),
		Buffer.from([0x3b]),
	]);
}

async function solidPng(width: number, height: number): Promise<Buffer> {
	return sharp({create: {width, height, channels: 3, background: {r: 20, g: 90, b: 200}}})
		.png()
		.toBuffer();
}

async function expectSourceTooLarge(promise: Promise<unknown>) {
	const error = await promise.then(
		() => null,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(InputValidationError);
	expect((error as InputValidationError).data).toMatchObject({
		errors: [{path: 'image', code: ValidationErrorCodes.NAMEPLATE_SOURCE_TOO_LARGE}],
	});
}

function expectNoPixelDecode() {
	expect(recorder.calls.filter((call) => call.kind === 'metadata').length).toBeGreaterThan(0);
	expect(recorder.calls.filter((call) => call.kind === 'decode')).toEqual([]);
}

beforeEach(() => {
	recordSharp();
	recorder.calls.length = 0;
	recorder.gate = null;
	recorder.inFlight = 0;
	recorder.maxInFlight = 0;
});

afterEach(() => {
	recorder.active = false;
	vi.restoreAllMocks();
});

/** S2 (review of charles/fluxer-native#1430): no banner source is decoded beyond the pixel budget. */
describe('NameplateImageService pixel limits', () => {
	test('limits_allow_real_banner_sources', () => {
		// A 4K screenshot is one frame; 150 frames of a 2x banner (1280×256) is the largest animation.
		expect(NAMEPLATE_MAX_SOURCE_FRAME_PIXELS).toBeGreaterThanOrEqual(3840 * 2160);
		expect(NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS).toBeGreaterThanOrEqual(150 * 1280 * 256);
	});

	test('refuses_an_oversized_still_before_decoding', async () => {
		const png = await solidPng(4100, 2100);
		const service = createService('png', false);
		recorder.active = true;
		await expectSourceTooLarge(service.prepare(dataUri(png, 'image/png'), BIG_UPLOAD));
		expectNoPixelDecode();
	});

	test('refuses_a_many_frame_animation_over_the_total_budget_before_decoding', async () => {
		// 130 frames of 1000×400: within the frame count, duration and per-frame size, 52 Mpx in all.
		const gif = manyFrameGif(1000, 400, 130);
		expect(130 * 1000 * 400).toBeGreaterThan(NAMEPLATE_MAX_SOURCE_TOTAL_PIXELS);
		const service = createService('gif', true);
		recorder.active = true;
		await expectSourceTooLarge(service.prepare(dataUri(gif, 'image/gif'), BIG_UPLOAD));
		expectNoPixelDecode();
	});

	test('refuses_a_decompression_bomb_before_decoding', async () => {
		// 256 Mpx declared in a few hundred bytes: under sharp's own default limit, so only ours stops it.
		const png = bombPng(16_000, 16_000);
		expect(png.length).toBeLessThan(1024);
		const service = createService('png', false);
		recorder.active = true;
		await expectSourceTooLarge(service.prepare(dataUri(png, 'image/png'), BIG_UPLOAD));
		expectNoPixelDecode();
	});

	test('the_decode_carries_sharps_pixel_limit', async () => {
		const png = await solidPng(1000, 300);
		const service = createService('png', false);
		recorder.active = true;
		await service.prepare(dataUri(png, 'image/png'), BIG_UPLOAD);
		const decodes = recorder.calls.filter((call) => call.kind === 'decode');
		expect(decodes).toHaveLength(1);
		expect(decodes[0]!.limitInputPixels).toBe(NAMEPLATE_MAX_SOURCE_FRAME_PIXELS);
	});

	test('encodes_run_at_most_the_limit_at_once_and_a_long_queue_is_retryable', async () => {
		const png = await solidPng(640, 128);
		const service = createService('png', false);
		let open: () => void = () => {};
		recorder.gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		recorder.active = true;
		const accepted = NAMEPLATE_ENCODE_CONCURRENCY + NAMEPLATE_ENCODE_QUEUE_MAX;
		const running = Array.from({length: accepted}, () => service.prepare(dataUri(png, 'image/png'), BIG_UPLOAD));
		// Wait until every accepted upload is encoding or queued.
		await vi.waitFor(
			() =>
				expect(nameplateEncodeLoadForTesting()).toEqual({
					active: NAMEPLATE_ENCODE_CONCURRENCY,
					waiting: NAMEPLATE_ENCODE_QUEUE_MAX,
				}),
			{timeout: 10_000, interval: 5},
		);
		expect(recorder.inFlight).toBe(NAMEPLATE_ENCODE_CONCURRENCY);
		const refused = await service.prepare(dataUri(png, 'image/png'), BIG_UPLOAD).then(
			() => null,
			(caught: unknown) => caught,
		);
		expect(refused).toBeInstanceOf(ServiceUnavailableError);
		expect((refused as ServiceUnavailableError).headers?.['Retry-After']).toBeDefined();
		open();
		const results = await Promise.all(running);
		expect(results).toHaveLength(accepted);
		expect(recorder.maxInFlight).toBe(NAMEPLATE_ENCODE_CONCURRENCY);
	});
});
