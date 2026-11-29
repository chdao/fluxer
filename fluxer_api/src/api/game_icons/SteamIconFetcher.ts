// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Steam side of game icons (spec 6.2): the GetItems lookup of one app's `community_icon` and
 * `library_capsule`, then the square icon image and the cover (the library capsule). Stateless; the caller owns
 * locks, budgets and the table.
 *
 * SSRF rule: no URL from Steam's answer or from a client is ever fetched. Every URL is built here from the
 * integer app id, a 40-hex hash checked against `STEAM_COMMUNITY_ICON_PATTERN` or a file name checked against
 * `STEAM_LIBRARY_CAPSULE_PATTERN`, and constants, and passes `assertAllowedSteamUrl` for its own kind of request
 * (the lookup host, the two icon hosts, or the one cover host) immediately before the call. Redirects are never
 * followed: the lookup fails on a 3xx, and every image request asks the media proxy to fail on one
 * (`follow_redirects: false`).
 *
 * A cover is decoration on the icon: a missing or malformed `library_capsule` is read as "no cover" and never
 * changes what the lookup answers about the icon.
 *
 * `none` is kept for well-formed answers only (spec 6.2, amended 2026-11-28): `success: 15` for the asked `id`,
 * the item with `visible: false`, or no or an empty `community_icon`. Every other answer is `failed` and is
 * retried with back-off, so a bad day at Steam cannot pin `none` on an app.
 */

import type {IMediaService, MediaProxyMetadataResponse} from '@app/api/infrastructure/IMediaService';
import type {ExternalFetchResponse, IUnfurlerService} from '@app/api/infrastructure/IUnfurlerService';
import {
	GAME_COVER_SOURCE_MAX_BYTES,
	GAME_COVER_SOURCE_SIZES,
	GAME_ICON_SOURCE_MAX_BYTES,
	GAME_ICON_SOURCE_MAX_EDGE,
	GAME_ICON_SOURCE_MIN_EDGE,
	STEAM_ALLOWED_HOSTS,
	STEAM_APP_ID_MAX,
	STEAM_APP_ID_MIN,
	STEAM_COMMUNITY_ICON_PATTERN,
	STEAM_IMAGE_FALLBACK_HOST,
	STEAM_IMAGE_HOST,
	STEAM_LIBRARY_CAPSULE_PATTERN,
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
	/** `libraryCapsule`: Steam's checked `library_capsule` file name, or null when it named none or a malformed one. */
	| {kind: 'icon'; communityIcon: string; libraryCapsule: string | null}
	/** `bad_answer` is no longer produced (a malformed answer is `failed`); it stays in the type for its users. */
	| {kind: 'none'; reason: 'unknown' | 'invisible' | 'no_icon' | 'bad_answer'}
	| {
			kind: 'failed';
			reason:
				| 'transport'
				| 'status'
				| 'redirect'
				| 'too_large'
				| 'content_type'
				| 'not_json'
				| 'shape'
				| 'app_mismatch'
				| 'success_code'
				| 'bad_icon';
	  };

export type SteamImage =
	| {kind: 'ok'; bytes: Buffer; width: number; height: number}
	| {
			kind: 'failed';
			reason: 'transport' | 'status' | 'format' | 'not_square' | 'edge' | 'too_large' | 'animated' | 'nsfw';
	  };

/** A cover source: a JPEG of one of `GAME_COVER_SOURCE_SIZES`. Only `transport` is worth asking again soon. */
export type SteamCover =
	| {kind: 'ok'; bytes: Buffer; width: number; height: number}
	| {kind: 'failed'; reason: 'transport' | 'format' | 'dimensions' | 'too_large' | 'nsfw'};

/** What `onRequest` is told before each outbound request. */
export type SteamRequestKind = 'lookup' | 'image' | 'cover';

export interface SteamIconFetcherOptions {
	/** Called right before each outbound request, so a fetch that falls back to the second host reports two. */
	onRequest?: (kind: SteamRequestKind) => void;
}

/** The only host a lookup may go to. */
export const STEAM_LOOKUP_HOSTS: ReadonlyArray<string> = Object.freeze([STEAM_LOOKUP_HOST]);
/** The only hosts an image request may go to. With `STEAM_LOOKUP_HOSTS`, exactly `STEAM_ALLOWED_HOSTS`. */
export const STEAM_IMAGE_HOSTS: ReadonlyArray<string> = Object.freeze([STEAM_IMAGE_HOST, STEAM_IMAGE_FALLBACK_HOST]);
/** The only host a cover request may go to: the primary image host, with no fallback. */
export const STEAM_COVER_HOSTS: ReadonlyArray<string> = Object.freeze([STEAM_IMAGE_HOST]);
/** How long one image request through the media proxy may take. */
export const STEAM_IMAGE_REQUEST_TIMEOUT_MS = 5_000;

const LOOKUP_PATH = '/IStoreBrowseService/GetItems/v1';
/** Steam's GetItems `success` for an id it does not know (recorded answers for ids 1 and 4000000001). */
const STEAM_SUCCESS_OK = 1;
const STEAM_SUCCESS_UNKNOWN = 15;
const HTTP_OK = 200;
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

/**
 * Throws unless `url` is HTTPS to one of `hosts` (by default any of `STEAM_ALLOWED_HOSTS`), on the default
 * port, without userinfo or fragment. Requests pass `STEAM_LOOKUP_HOSTS` or `STEAM_IMAGE_HOSTS`.
 */
export function assertAllowedSteamUrl(url: URL, hosts: ReadonlyArray<string> = STEAM_ALLOWED_HOSTS): void {
	if (url.protocol !== 'https:') throw new GameIconUrlRefused('not https');
	if (!hosts.includes(url.hostname) || !STEAM_ALLOWED_HOSTS.includes(url.hostname) || url.host !== url.hostname) {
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

/** `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/<appid>/<library_capsule>`. */
export function buildCoverUrl(appId: number, libraryCapsule: string): URL {
	assertAppId(appId);
	if (!STEAM_LIBRARY_CAPSULE_PATTERN.test(libraryCapsule)) {
		throw new GameIconUrlRefused(
			'library capsule is not library_600x900.jpg or library_capsule.jpg under an optional 40-hex directory',
		);
	}
	const url = new URL(`https://${STEAM_IMAGE_HOST}/store_item_assets/steam/apps/${appId}/${libraryCapsule}`);
	// The pattern allows no `.`, `%`, `?` or `#` that URL parsing could turn into another path.
	if (url.pathname !== `/store_item_assets/steam/apps/${appId}/${libraryCapsule}` || url.search !== '') {
		throw new GameIconUrlRefused('cover url changed in parsing');
	}
	return url;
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

type LookupFailure = Extract<SteamLookup, {kind: 'failed'}>;

function lookupFailed(reason: LookupFailure['reason']): LookupFailure {
	return {kind: 'failed', reason};
}

/**
 * Reads a GetItems answer for `appId`. Only the checked hash leaves this function; nothing else of it is used.
 * `none` only for the three well-formed answers; anything else is `failed`, each cause with its own reason.
 */
function readLookupAnswer(appId: number, body: string): SteamLookup {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return lookupFailed('not_json');
	}
	const response = isRecord(parsed) ? parsed.response : undefined;
	const items = isRecord(response) ? response.store_items : undefined;
	const records = Array.isArray(items) ? items.filter(isRecord) : [];
	if (records.length === 0) return lookupFailed('shape');
	// The item is matched by `id`, the id asked for. Steam's answer for an id it does not know (recorded
	// 2026-11-28) is `{id: <asked>, success: 15, visible: false, appid: 0}`, so `appid` is checked only once the
	// item says `success: 1`.
	const item = records.find((candidate) => candidate.id === appId);
	if (!item) return lookupFailed('app_mismatch');
	if (item.success === STEAM_SUCCESS_UNKNOWN) return {kind: 'none', reason: 'unknown'};
	if (item.success !== STEAM_SUCCESS_OK) return lookupFailed('success_code');
	if (item.appid !== appId) return lookupFailed('app_mismatch');
	if (item.visible === false) return {kind: 'none', reason: 'invisible'};
	if (item.visible !== true) return lookupFailed('shape');
	if (item.assets === undefined) return {kind: 'none', reason: 'no_icon'};
	if (!isRecord(item.assets)) return lookupFailed('shape');
	const icon = item.assets.community_icon;
	if (icon === undefined || icon === null || icon === '') return {kind: 'none', reason: 'no_icon'};
	if (typeof icon !== 'string' || !STEAM_COMMUNITY_ICON_PATTERN.test(icon)) return lookupFailed('bad_icon');
	const capsule = item.assets.library_capsule;
	const libraryCapsule = typeof capsule === 'string' && STEAM_LIBRARY_CAPSULE_PATTERN.test(capsule) ? capsule : null;
	return {kind: 'icon', communityIcon: icon, libraryCapsule};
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

type CoverFailure = Extract<SteamCover, {kind: 'failed'}>;

function coverFailed(reason: CoverFailure['reason']): CoverFailure {
	return {kind: 'failed', reason};
}

/** Whether `width` by `height` is one of `GAME_COVER_SOURCE_SIZES`. */
function coverSourceSize(width: number, height: number): boolean {
	return GAME_COVER_SOURCE_SIZES.some(([w, h]) => w === width && h === height);
}

/**
 * Checks a cover answer like `readImageAnswer` does an icon: the bytes decide. Only a still baseline-or-progressive
 * JPEG of one of `GAME_COVER_SOURCE_SIZES`, at most `GAME_COVER_SOURCE_MAX_BYTES`, with no EXIF rotation (which
 * would make it another size once oriented), is accepted.
 */
async function readCoverAnswer(meta: MediaProxyMetadataResponse): Promise<SteamCover> {
	if (meta.nsfw) return coverFailed('nsfw');
	if (meta.size > GAME_COVER_SOURCE_MAX_BYTES) return coverFailed('too_large');
	if (!meta.base64) return coverFailed('format');
	const bytes = Buffer.from(meta.base64, 'base64');
	if (bytes.length === 0) return coverFailed('format');
	if (bytes.length > GAME_COVER_SOURCE_MAX_BYTES) return coverFailed('too_large');

	// Header only; nothing is decoded here.
	const decoded = await sharp(bytes, {animated: true, limitInputPixels: false})
		.metadata()
		.catch(() => null);
	if (!decoded) return coverFailed('format');
	if (
		meta.animated === true ||
		(decoded.pages ?? 1) > 1 ||
		decoded.format !== 'jpeg' ||
		meta.format.toLowerCase() !== 'jpeg' ||
		mediaType(meta.content_type) !== 'image/jpeg' ||
		(decoded.orientation ?? 1) !== 1
	) {
		return coverFailed('format');
	}
	const width = decoded.width ?? 0;
	const height = decoded.height ?? 0;
	if (!coverSourceSize(width, height)) return coverFailed('dimensions');
	return {kind: 'ok', bytes, width, height};
}

export class SteamIconFetcher {
	constructor(
		private readonly unfurler: IUnfurlerService,
		private readonly media: IMediaService,
		private readonly options: SteamIconFetcherOptions = {},
	) {}

	/** One GetItems call for `appId`. Only a well-formed answer is `none`; every other one is `failed`. */
	async lookup(appId: number): Promise<SteamLookup> {
		const url = buildLookupUrl(appId);
		assertAllowedSteamUrl(url, STEAM_LOOKUP_HOSTS);
		this.options.onRequest?.('lookup');
		let response: ExternalFetchResponse;
		try {
			response = await this.unfurler.fetchExternal({
				method: 'GET',
				url: url.href,
				headers: [['accept', 'application/json']],
				body: null,
			});
		} catch {
			return lookupFailed('transport');
		}
		const {status} = response;
		if (status >= 300 && status < 400) return lookupFailed('redirect');
		if (status !== HTTP_OK) return lookupFailed('status');
		if (Buffer.byteLength(response.body, 'utf8') > STEAM_LOOKUP_MAX_BYTES) return lookupFailed('too_large');
		if (mediaType(headerValue(response, 'content-type')) !== 'application/json') return lookupFailed('content_type');
		return readLookupAnswer(appId, response.body);
	}

	/**
	 * The image for a hash `lookup` answered, through the media proxy (its `public_net_policy`, and its NSFW
	 * block if an NSFW endpoint is configured), with redirects refused and a `STEAM_IMAGE_REQUEST_TIMEOUT_MS`
	 * timeout. The fallback host is asked only when the proxy could not fetch the primary at all (a refused
	 * redirect included); a bad image is final.
	 */
	async fetchImage(appId: number, communityIcon: string): Promise<SteamImage> {
		const [primary, fallback] = buildImageUrls(appId, communityIcon);
		const first = await this.fetchOne(primary);
		if (first.kind === 'failed' && first.reason === 'transport') return this.fetchOne(fallback);
		return first;
	}

	/**
	 * The cover for a `libraryCapsule` that `lookup` answered, through the media proxy exactly as an icon image
	 * (public network policy, NSFW block if configured, `follow_redirects: false`, the same timeout), from
	 * `STEAM_IMAGE_HOST` only. One request: a refused redirect, a 404 and a timeout are all `transport`.
	 */
	async fetchCover(appId: number, libraryCapsule: string): Promise<SteamCover> {
		const url = buildCoverUrl(appId, libraryCapsule);
		assertAllowedSteamUrl(url, STEAM_COVER_HOSTS);
		this.options.onRequest?.('cover');
		let meta: MediaProxyMetadataResponse | null;
		try {
			meta = await this.media.getMetadata(
				{type: 'external', url: url.href, with_base64: true, nsfw: 'block', follow_redirects: false},
				{sizeBytes: GAME_COVER_SOURCE_MAX_BYTES, timeoutMs: STEAM_IMAGE_REQUEST_TIMEOUT_MS},
			);
		} catch (error) {
			return coverFailed(error instanceof ExplicitContentCannotBeSentError ? 'nsfw' : 'transport');
		}
		if (!meta) return coverFailed('transport');
		return readCoverAnswer(meta);
	}

	private async fetchOne(url: URL): Promise<SteamImage> {
		assertAllowedSteamUrl(url, STEAM_IMAGE_HOSTS);
		this.options.onRequest?.('image');
		let meta: MediaProxyMetadataResponse | null;
		try {
			meta = await this.media.getMetadata(
				{type: 'external', url: url.href, with_base64: true, nsfw: 'block', follow_redirects: false},
				{sizeBytes: GAME_ICON_SOURCE_MAX_BYTES, timeoutMs: STEAM_IMAGE_REQUEST_TIMEOUT_MS},
			);
		} catch (error) {
			return imageFailed(error instanceof ExplicitContentCannotBeSentError ? 'nsfw' : 'transport');
		}
		// The media service answers `null` for every proxy failure, so a missing image, a 5xx, a refused redirect
		// and a timeout look alike.
		if (!meta) return imageFailed('transport');
		return readImageAnswer(meta);
	}
}
