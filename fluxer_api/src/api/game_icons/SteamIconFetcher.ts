// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Steam side of game icons (spec 6.2): the GetItems lookup of one app's `community_icon`, then the square
 * image itself. Stateless; the caller owns locks, budgets and the table.
 *
 * SSRF rule: no URL from Steam's answer or from a client is ever fetched. Every URL is built here from the
 * integer app id, a 40-hex hash checked against `STEAM_COMMUNITY_ICON_PATTERN`, and constants, and passes
 * `assertAllowedSteamUrl` immediately before the call. Redirects from the lookup are never followed.
 */

import type {IMediaService, MediaProxyMetadataResponse} from '@app/api/infrastructure/IMediaService';
import type {ExternalFetchResponse, IUnfurlerService} from '@app/api/infrastructure/IUnfurlerService';
import {
	GAME_ICON_SOURCE_MAX_BYTES,
	GAME_ICON_SOURCE_MAX_EDGE,
	GAME_ICON_SOURCE_MIN_EDGE,
	STEAM_ALLOWED_HOSTS,
	STEAM_APP_ID_MAX,
	STEAM_APP_ID_MIN,
	STEAM_COMMUNITY_ICON_PATTERN,
	STEAM_IMAGE_FALLBACK_HOST,
	STEAM_IMAGE_HOST,
	STEAM_LOOKUP_HOST,
	STEAM_LOOKUP_MAX_BYTES,
} from '@fluxer/constants/src/GameIconConstants';
import {ExplicitContentCannotBeSentError} from '@fluxer/errors/src/domains/moderation/ExplicitContentCannotBeSentError';
import sharp from 'sharp';

/** A URL the fetcher would not request, or an input it would not build one from. A bug, never a Steam answer. */
export class GameIconUrlRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'GameIconUrlRefused';
	}
}

export type SteamLookup =
	| {kind: 'icon'; communityIcon: string}
	| {kind: 'none'; reason: 'unknown' | 'invisible' | 'no_icon' | 'bad_answer'}
	| {kind: 'failed'; reason: 'transport' | 'status' | 'redirect' | 'too_large'};

export type SteamImage =
	| {kind: 'ok'; bytes: Buffer; width: number; height: number}
	| {
			kind: 'failed';
			reason: 'transport' | 'status' | 'format' | 'not_square' | 'edge' | 'too_large' | 'animated' | 'nsfw';
	  };

const LOOKUP_PATH = '/IStoreBrowseService/GetItems/v1';
/** Steam's GetItems `success` for an id it does not know (probe, id 1). */
const STEAM_SUCCESS_OK = 1;
const STEAM_SUCCESS_UNKNOWN = 15;
const HTTP_TOO_MANY_REQUESTS = 429;
/** What sharp must itself recognise in the bytes. APNG reads as `png` and is caught separately. */
const IMAGE_FORMATS: ReadonlySet<string> = new Set(['jpeg', 'png', 'webp']);
const IMAGE_CONTENT_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PNG_SIGNATURE_BYTES = 8;
const PNG_CHUNK_OVERHEAD = 12;

function assertAppId(appId: number): void {
	if (!Number.isSafeInteger(appId) || appId < STEAM_APP_ID_MIN || appId > STEAM_APP_ID_MAX) {
		throw new GameIconUrlRefused('steam app id out of range');
	}
}

/** Throws unless `url` is HTTPS to one of `STEAM_ALLOWED_HOSTS`, on the default port, without userinfo or fragment. */
export function assertAllowedSteamUrl(url: URL): void {
	if (url.protocol !== 'https:') throw new GameIconUrlRefused('not https');
	if (!STEAM_ALLOWED_HOSTS.includes(url.hostname) || url.host !== url.hostname) {
		throw new GameIconUrlRefused('host not allowed');
	}
	if (url.port !== '') throw new GameIconUrlRefused('port not allowed');
	if (url.username !== '' || url.password !== '') throw new GameIconUrlRefused('userinfo not allowed');
	if (url.hash !== '' || url.href.includes('#')) throw new GameIconUrlRefused('fragment not allowed');
}

/** `https://api.steampowered.com/IStoreBrowseService/GetItems/v1?input_json=…`, from the integer and constants only. */
export function buildLookupUrl(appId: number): URL {
	assertAppId(appId);
	const url = new URL(`https://${STEAM_LOOKUP_HOST}${LOOKUP_PATH}`);
	url.searchParams.set(
		'input_json',
		JSON.stringify({
			ids: [{appid: appId}],
			context: {language: 'english', country_code: 'US'},
			data_request: {include_assets: true},
		}),
	);
	return url;
}

/** The fastly `community_assets` URL, then the akamai `steamcommunity` one (probe: same bytes). */
export function buildImageUrls(appId: number, communityIcon: string): [URL, URL] {
	assertAppId(appId);
	if (!STEAM_COMMUNITY_ICON_PATTERN.test(communityIcon)) {
		throw new GameIconUrlRefused('community icon is not 40 lowercase hex');
	}
	return [
		new URL(`https://${STEAM_IMAGE_HOST}/community_assets/images/apps/${appId}/${communityIcon}.jpg`),
		new URL(`https://${STEAM_IMAGE_FALLBACK_HOST}/steamcommunity/public/images/apps/${appId}/${communityIcon}.jpg`),
	];
}

function headerValue(response: ExternalFetchResponse, name: string): string | null {
	const found = response.headers.find(([key]) => key.toLowerCase() === name);
	return found ? found[1] : null;
}

function mediaType(contentType: string | null | undefined): string {
	return (contentType ?? '').split(';')[0]!.trim().toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a GetItems answer for `appId`. Only the checked hash leaves this function; nothing else of it is used. */
function readLookupAnswer(appId: number, body: string): SteamLookup {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return {kind: 'none', reason: 'bad_answer'};
	}
	const response = isRecord(parsed) ? parsed.response : undefined;
	const items = isRecord(response) ? response.store_items : undefined;
	const item = Array.isArray(items) ? items[0] : undefined;
	if (!isRecord(item) || item.appid !== appId) return {kind: 'none', reason: 'bad_answer'};
	if (item.success === STEAM_SUCCESS_UNKNOWN) return {kind: 'none', reason: 'unknown'};
	if (item.success !== STEAM_SUCCESS_OK) return {kind: 'none', reason: 'bad_answer'};
	if (item.visible !== true) return {kind: 'none', reason: 'invisible'};
	const icon = isRecord(item.assets) ? item.assets.community_icon : undefined;
	if (icon === undefined || icon === null || icon === '') return {kind: 'none', reason: 'no_icon'};
	if (typeof icon !== 'string' || !STEAM_COMMUNITY_ICON_PATTERN.test(icon)) {
		return {kind: 'none', reason: 'bad_answer'};
	}
	return {kind: 'icon', communityIcon: icon};
}

/** Whether a PNG announces an APNG animation (`acTL` before the first `IDAT`); sharp reads only the first frame. */
function pngAnnouncesAnimation(bytes: Buffer): boolean {
	let offset = PNG_SIGNATURE_BYTES;
	while (offset + PNG_CHUNK_OVERHEAD <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const type = bytes.toString('latin1', offset + 4, offset + 8);
		if (type === 'IDAT' || type === 'IEND') return false;
		if (type === 'acTL') return true;
		offset += PNG_CHUNK_OVERHEAD + length;
	}
	return false;
}

type ImageFailure = Extract<SteamImage, {kind: 'failed'}>;

function imageFailed(reason: ImageFailure['reason']): ImageFailure {
	return {kind: 'failed', reason};
}

/**
 * Checks the proxy's answer and then the bytes themselves: the bytes decide the format, the edges and whether
 * the image animates, so a proxy answer that lies about any of them is still refused.
 */
async function readImageAnswer(meta: MediaProxyMetadataResponse): Promise<SteamImage> {
	if (meta.nsfw) return imageFailed('nsfw');
	if (meta.size > GAME_ICON_SOURCE_MAX_BYTES) return imageFailed('too_large');
	if (!meta.base64) return imageFailed('format');
	const bytes = Buffer.from(meta.base64, 'base64');
	if (bytes.length === 0) return imageFailed('format');
	if (bytes.length > GAME_ICON_SOURCE_MAX_BYTES) return imageFailed('too_large');

	// Header only; nothing is decoded here.
	const decoded = await sharp(bytes, {animated: true, limitInputPixels: false})
		.metadata()
		.catch(() => null);
	if (!decoded) return imageFailed('format');
	if (
		meta.animated === true ||
		(decoded.pages ?? 1) > 1 ||
		(decoded.format === 'png' && pngAnnouncesAnimation(bytes))
	) {
		return imageFailed('animated');
	}
	if (
		!decoded.format ||
		!IMAGE_FORMATS.has(decoded.format) ||
		!IMAGE_FORMATS.has(meta.format.toLowerCase()) ||
		!IMAGE_CONTENT_TYPES.has(mediaType(meta.content_type))
	) {
		return imageFailed('format');
	}
	const width = decoded.width ?? 0;
	const height = decoded.height ?? 0;
	if (width !== height) return imageFailed('not_square');
	if (width < GAME_ICON_SOURCE_MIN_EDGE || width > GAME_ICON_SOURCE_MAX_EDGE) return imageFailed('edge');
	return {kind: 'ok', bytes, width, height};
}

export class SteamIconFetcher {
	constructor(
		private readonly unfurler: IUnfurlerService,
		private readonly media: IMediaService,
	) {}

	/** One GetItems call for `appId`. Transport errors, 429, 5xx, 3xx and oversize answers are `failed`. */
	async lookup(appId: number): Promise<SteamLookup> {
		const url = buildLookupUrl(appId);
		assertAllowedSteamUrl(url);
		let response: ExternalFetchResponse;
		try {
			response = await this.unfurler.fetchExternal({
				method: 'GET',
				url: url.href,
				headers: [['accept', 'application/json']],
				body: null,
			});
		} catch {
			return {kind: 'failed', reason: 'transport'};
		}
		const {status} = response;
		if (status >= 300 && status < 400) return {kind: 'failed', reason: 'redirect'};
		if (status >= 500 || status === HTTP_TOO_MANY_REQUESTS) return {kind: 'failed', reason: 'status'};
		if (status !== 200) return {kind: 'none', reason: 'bad_answer'};
		if (Buffer.byteLength(response.body, 'utf8') > STEAM_LOOKUP_MAX_BYTES) {
			return {kind: 'failed', reason: 'too_large'};
		}
		if (mediaType(headerValue(response, 'content-type')) !== 'application/json') {
			return {kind: 'none', reason: 'bad_answer'};
		}
		return readLookupAnswer(appId, response.body);
	}

	/**
	 * The image for a hash `lookup` answered, through the media proxy (its `public_net_policy` and NSFW block).
	 * The fallback host is asked only when the proxy could not fetch the primary at all; a bad image is final.
	 */
	async fetchImage(appId: number, communityIcon: string): Promise<SteamImage> {
		const [primary, fallback] = buildImageUrls(appId, communityIcon);
		const first = await this.fetchOne(primary);
		if (first.kind === 'failed' && first.reason === 'transport') return this.fetchOne(fallback);
		return first;
	}

	private async fetchOne(url: URL): Promise<SteamImage> {
		assertAllowedSteamUrl(url);
		let meta: MediaProxyMetadataResponse | null;
		try {
			meta = await this.media.getMetadata(
				{type: 'external', url: url.href, with_base64: true, nsfw: 'block'},
				{sizeBytes: GAME_ICON_SOURCE_MAX_BYTES},
			);
		} catch (error) {
			return imageFailed(error instanceof ExplicitContentCannotBeSentError ? 'nsfw' : 'transport');
		}
		// The media service answers `null` for every proxy failure, so a missing image and a 5xx look alike.
		if (!meta) return imageFailed('transport');
		return readImageAnswer(meta);
	}
}
