// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Test-only fakes for the two services the Steam fetcher talks through. Nothing here opens a socket: every
 * answer comes from a script, and every URL asked for is recorded, per fake and in `allRequestedSteamUrls`
 * (all fakes of one test file), so a test can prove no URL outside the allow-list was ever requested.
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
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

export type SteamFixtureName = 'steam_getitems_1145360.json' | 'steam_getitems_unknown_1.json';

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

/** The Hades fixture's `assets.community_icon`. */
export const HADES_APP_ID = 1145360;
export const HADES_COMMUNITY_ICON = '8a3fca365e1b7c2d4f6a8b0c1d2e3f4051629abc';

/** Every URL any fake of this test file was asked for, in order. */
export const allRequestedSteamUrls: Array<string> = [];

export function jsonAnswer(body: unknown, status = 200): ExternalFetchResponse {
	return {
		status,
		headers: [['content-type', 'application/json; charset=utf-8']],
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

	constructor(private script: MediaScript = () => null) {
		super(new MockStorageService());
	}

	answerWith(script: MediaScript): void {
		this.script = script;
	}

	override async getMetadata(
		request: MediaProxyMetadataRequest,
		_options?: MediaProxyMetadataOptions,
	): Promise<MediaProxyMetadataResponse | null> {
		if (request.type !== 'external') return super.getMetadata(request);
		this.externalRequests.push(request);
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
