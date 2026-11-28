// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import {GAME_ICON_SOURCE_MAX_EDGE, GAME_ICON_STORED_MAX_EDGE} from '@fluxer/constants/src/GameIconConstants';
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
	return {
		webp: data,
		hash: crypto.createHash('sha256').update(data).digest('hex').slice(0, 16),
		edge: Math.max(info.width, info.height),
	};
}
