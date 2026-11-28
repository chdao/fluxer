// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import {
	GAME_COVER_SOURCE_SIZES,
	GAME_COVER_STORED_EDGE,
	GAME_ICON_SOURCE_MAX_EDGE,
	GAME_ICON_STORED_MAX_EDGE,
} from '@fluxer/constants/src/GameIconConstants';
import sharp from 'sharp';

export interface EncodedGameIcon {
	webp: Buffer;
	/** `sha256(webp)` as hex, first 16 characters: the media path's `<hash>`. */
	hash: string;
	/** The stored edge in pixels: the source's, or `GAME_ICON_STORED_MAX_EDGE` when larger. */
	edge: number;
}

/** sharp refuses to decode more pixels than a largest accepted source (spec 6.2: at most 256 px). */
const MAX_INPUT_PIXELS = GAME_ICON_SOURCE_MAX_EDGE * GAME_ICON_SOURCE_MAX_EDGE;

/**
 * Re-encodes a checked source image (spec 6.2 step 4): lossless WebP, every metadata chunk dropped (sharp keeps
 * none unless asked), scaled down to fit `GAME_ICON_STORED_MAX_EDGE` and never enlarged. Rejects when sharp
 * cannot decode the bytes.
 */
export async function encodeGameIcon(bytes: Buffer): Promise<EncodedGameIcon> {
	const {data, info} = await sharp(bytes, {limitInputPixels: MAX_INPUT_PIXELS})
		.rotate()
		.resize(GAME_ICON_STORED_MAX_EDGE, GAME_ICON_STORED_MAX_EDGE, {fit: 'inside', withoutEnlargement: true})
		.webp({lossless: true})
		.toBuffer({resolveWithObject: true});
	return {webp: data, hash: storedHash(data), edge: Math.max(info.width, info.height)};
}

/** `sha256(webp)` as hex, first 16 characters: the rule for icons and covers alike. */
function storedHash(webp: Buffer): string {
	return crypto.createHash('sha256').update(webp).digest('hex').slice(0, 16);
}

/** sharp refuses to decode more pixels than the largest accepted cover source. */
const MAX_COVER_INPUT_PIXELS = Math.max(...GAME_COVER_SOURCE_SIZES.map(([w, h]) => w * h));
/** Lossy: a 128 px crop of box art is a photograph, about a tenth of the lossless size at this quality. */
const COVER_WEBP_QUALITY = 85;

/**
 * Makes the stored cover from a checked cover source (a 2:3 JPEG, `readCoverAnswer`): the top square, from (0,0)
 * to (width,width), scaled to `GAME_COVER_STORED_EDGE` square, WebP with every metadata chunk dropped. The crop is
 * done here with sharp, as the icon's re-encode is: the media proxy only fetches and checks the source. Rejects
 * when sharp cannot decode the bytes or the source is not taller than wide.
 */
export async function encodeGameCover(bytes: Buffer): Promise<EncodedGameIcon> {
	const source = sharp(bytes, {limitInputPixels: MAX_COVER_INPUT_PIXELS});
	const {width, height} = await source.metadata();
	if (!width || !height || height < width) throw new Error('cover source is not taller than wide');
	const {data, info} = await source
		.extract({left: 0, top: 0, width, height: width})
		.resize(GAME_COVER_STORED_EDGE, GAME_COVER_STORED_EDGE, {fit: 'fill'})
		.webp({quality: COVER_WEBP_QUALITY})
		.toBuffer({resolveWithObject: true});
	return {webp: data, hash: storedHash(data), edge: Math.max(info.width, info.height)};
}
