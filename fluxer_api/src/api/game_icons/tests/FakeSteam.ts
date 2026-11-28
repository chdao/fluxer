// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Test-only fakes for the two services the Steam fetcher talks through. Nothing here opens a socket: every
 * answer comes from a script, and every URL asked for is recorded, per fake and in `allRequestedSteamUrls`
 * (all fakes of one test file), so a test can prove no URL outside the allow-list was ever requested.
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';
import type {
	MediaProxyMetadataOptions,
	MediaProxyMetadataRequest,
	MediaProxyMetadataResponse,
} from '@app/api/infrastructure/IMediaService';
import type {ExternalFetchRequest, ExternalFetchResponse} from '@app/api/infrastructure/IUnfurlerService';
import {MockStorageService} from '@app/api/test/mocks/MockStorageService';
import {NoopUnfurlerService} from '@app/api/test/mocks/NoopUnfurlerService';
import {TestMediaService} from '@app/api/test/TestMediaService';
import sharp from 'sharp';

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** Recorded answers of Steam's public GetItems endpoint (see fixtures/README.md). */
export type SteamFixtureName =
	| 'steam_getitems_1145360.json'
	| 'steam_getitems_730.json'
	| 'steam_getitems_1.json'
	| 'steam_getitems_4000000001.json';

/** Recorded Steam pictures (see fixtures/README.md). */
export type SteamPictureFixtureName = 'steam_library_capsule_1145360.jpg' | 'steam_library_capsule_730.jpg';

/** A recorded picture, byte for byte. */
export function loadSteamPicture(name: SteamPictureFixtureName): Buffer {
	return fs.readFileSync(path.join(FIXTURES_DIR, name));
}

/** A fixture as text, exactly as checked in. */
export function loadSteamFixtureText(name: SteamFixtureName): string {
	return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

/** A fixture parsed, for tests that mutate it. */
export function loadSteamFixture(name: SteamFixtureName): SteamGetItemsAnswer {
	return JSON.parse(loadSteamFixtureText(name)) as SteamGetItemsAnswer;
}

export interface SteamGetItemsAnswer {
	response: {store_items: Array<Record<string, unknown>>};
}

/** The Hades fixture's app id and `assets.community_icon`. */
export const HADES_APP_ID = 1145360;
export const HADES_COMMUNITY_ICON = '8a3fca36a00883e8066263ad35dd15d77a1f9abc';
/** The Hades fixture's `assets.library_capsule` (recorded without a hash directory). */
export const HADES_LIBRARY_CAPSULE = 'library_600x900.jpg';

/** Whether a media request is for a cover (`store_item_assets`), not an icon. */
export function isCoverUrl(url: string): boolean {
	return new URL(url).pathname.startsWith('/store_item_assets/');
}
/** The `content-type` Steam answered the recorded lookups with (2026-11-28). */
export const RECORDED_STEAM_CONTENT_TYPE = 'application/json; charset=UTF-8';

/** Every URL any fake of this test file was asked for, in order. */
export const allRequestedSteamUrls: Array<string> = [];

export function jsonAnswer(body: unknown, status = 200): ExternalFetchResponse {
	return {
		status,
		headers: [['content-type', RECORDED_STEAM_CONTENT_TYPE]],
		body: typeof body === 'string' ? body : JSON.stringify(body),
	};
}

type UnfurlerScript = (request: ExternalFetchRequest) => ExternalFetchResponse | Promise<ExternalFetchResponse>;

/** `IUnfurlerService` whose `fetchExternal` answers from a script (by default the Hades fixture). */
export class FakeSteamUnfurler extends NoopUnfurlerService {
	readonly requests: Array<ExternalFetchRequest> = [];

	constructor(private script: UnfurlerScript = () => jsonAnswer(loadSteamFixtureText('steam_getitems_1145360.json'))) {
		super();
	}

	answerWith(script: UnfurlerScript): void {
		this.script = script;
	}

	override async fetchExternal(request: ExternalFetchRequest): Promise<ExternalFetchResponse> {
		this.requests.push(request);
		allRequestedSteamUrls.push(request.url);
		return this.script(request);
	}
}

/** What the media proxy's metadata endpoint says about one image; `null` is the proxy's "could not fetch". */
export type MediaAnswer = MediaProxyMetadataResponse | null;
type MediaScript = (url: string) => MediaAnswer | Promise<MediaAnswer>;

/** `IMediaService` whose external `getMetadata` answers from a script; other request types are the test ones. */
export class FakeSteamMedia extends TestMediaService {
	readonly externalRequests: Array<MediaProxyMetadataRequest & {type: 'external'}> = [];
	/** The options of each external request, in the same order. */
	readonly externalOptions: Array<MediaProxyMetadataOptions | undefined> = [];

	constructor(private script: MediaScript = () => null) {
		super(new MockStorageService());
	}

	answerWith(script: MediaScript): void {
		this.script = script;
	}

	override async getMetadata(
		request: MediaProxyMetadataRequest,
		options?: MediaProxyMetadataOptions,
	): Promise<MediaProxyMetadataResponse | null> {
		if (request.type !== 'external') return super.getMetadata(request);
		this.externalRequests.push(request);
		this.externalOptions.push(options);
		allRequestedSteamUrls.push(request.url);
		return this.script(request.url);
	}
}

/** The media proxy's answer for these bytes, read with sharp as the proxy would; `overrides` lie on purpose. */
export async function metadataFor(
	bytes: Buffer,
	overrides: Partial<MediaProxyMetadataResponse> = {},
): Promise<MediaProxyMetadataResponse> {
	const meta = await sharp(bytes, {animated: true}).metadata();
	const format = meta.format === 'heif' ? 'avif' : (meta.format ?? 'unknown');
	const pages = meta.pages ?? 1;
	return {
		format,
		content_type: format === 'svg' ? 'image/svg+xml' : `image/${format}`,
		content_hash: 'fake',
		size: bytes.length,
		width: meta.width ?? null,
		height: meta.pageHeight ?? meta.height ?? null,
		animated: pages > 1,
		nsfw: false,
		base64: bytes.toString('base64'),
		...overrides,
	};
}

/** A plain square-or-not test picture: a colour gradient, so lossless encodes are not trivially tiny. */
export async function testImage(
	width: number,
	height: number,
	format: 'jpeg' | 'png' | 'webp' | 'gif' | 'avif' = 'jpeg',
): Promise<Buffer> {
	const pixels = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 3;
			pixels[i] = (x * 255) / Math.max(1, width - 1);
			pixels[i + 1] = (y * 255) / Math.max(1, height - 1);
			pixels[i + 2] = ((x + y) * 7) % 256;
		}
	}
	const image = sharp(pixels, {raw: {width, height, channels: 3}});
	switch (format) {
		case 'jpeg':
			return image.jpeg({quality: 90}).toBuffer();
		case 'png':
			return image.png().toBuffer();
		case 'webp':
			return image.webp().toBuffer();
		case 'gif':
			return image.gif().toBuffer();
		case 'avif':
			return image.avif().toBuffer();
	}
}

/** A two-frame animation of `edge`×`edge`. */
export async function animatedImage(edge: number, format: 'webp' | 'gif'): Promise<Buffer> {
	const frameBytes = edge * edge * 3;
	const raw = Buffer.alloc(frameBytes * 2);
	raw.fill(0x33, 0, frameBytes);
	raw.fill(0x99, frameBytes);
	const animated = sharp(raw, {raw: {width: edge, height: edge * 2, channels: 3, pageHeight: edge}});
	return format === 'webp'
		? animated.webp({loop: 0, delay: [100, 100]}).toBuffer()
		: animated.gif({loop: 0, delay: [100, 100]}).toBuffer();
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(zlib.crc32(typeAndData));
	return Buffer.concat([length, typeAndData, crc]);
}

function apngFrameControl(sequence: number, edge: number): Buffer {
	const data = Buffer.alloc(26);
	data.writeUInt32BE(sequence, 0);
	data.writeUInt32BE(edge, 4);
	data.writeUInt32BE(edge, 8);
	// x and y offsets stay 0; a 1/10 s delay; no dispose, no blend.
	data.writeUInt16BE(1, 20);
	data.writeUInt16BE(10, 22);
	return pngChunk('fcTL', data);
}

/**
 * A hand-made two-frame APNG of `edge`×`edge`: a still PNG from sharp with `acTL` and the first `fcTL` put
 * before its `IDAT`, and a second frame (`fcTL` and an `fdAT` of the same pixels) after it. Decoders without
 * APNG support, sharp included, read it as a still PNG of the first frame.
 */
export async function handMadeApng(edge: number): Promise<Buffer> {
	const still = await testImage(edge, edge, 'png');
	const signature = still.subarray(0, 8);
	const chunks: Array<{type: string; data: Buffer}> = [];
	for (let offset = 8; offset < still.length; ) {
		const length = still.readUInt32BE(offset);
		chunks.push({
			type: still.toString('latin1', offset + 4, offset + 8),
			data: still.subarray(offset + 8, offset + 8 + length),
		});
		offset += 12 + length;
	}
	const idat = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
	const actl = Buffer.alloc(8);
	actl.writeUInt32BE(2, 0);
	actl.writeUInt32BE(0, 4);
	const sequence = Buffer.alloc(4);
	sequence.writeUInt32BE(2);
	const out: Array<Buffer> = [signature];
	for (const chunk of chunks) {
		if (chunk.type === 'IDAT') continue;
		if (chunk.type === 'IEND') {
			out.push(pngChunk('acTL', actl), apngFrameControl(0, edge), pngChunk('IDAT', idat));
			out.push(apngFrameControl(1, edge), pngChunk('fdAT', Buffer.concat([sequence, idat])));
		}
		out.push(pngChunk(chunk.type, chunk.data));
	}
	return Buffer.concat(out);
}
