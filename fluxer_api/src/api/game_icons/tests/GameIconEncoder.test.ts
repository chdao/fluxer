// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import {encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import {testImage} from '@app/api/game_icons/tests/FakeSteam';
import {GAME_ICON_HASH_PATTERN} from '@fluxer/constants/src/GameIconConstants';
import sharp from 'sharp';
import {describe, expect, it} from 'vitest';

async function rawPixels(bytes: Buffer): Promise<Buffer> {
	return sharp(bytes).removeAlpha().raw().toBuffer();
}

describe('encodeGameIcon', () => {
	it('32_jpeg_becomes_32_lossless_webp', async () => {
		const source = await testImage(32, 32, 'jpeg');
		const {webp, edge} = await encodeGameIcon(source);
		const meta = await sharp(webp).metadata();
		expect(meta).toMatchObject({format: 'webp', width: 32, height: 32});
		expect(edge).toBe(32);
		// Lossless: the decoded pixels are exactly the source's decoded pixels.
		expect((await rawPixels(webp)).equals(await rawPixels(source))).toBe(true);
	});

	it('256_png_becomes_64', async () => {
		const {webp, edge} = await encodeGameIcon(await testImage(256, 256, 'png'));
		expect(await sharp(webp).metadata()).toMatchObject({format: 'webp', width: 64, height: 64});
		expect(edge).toBe(64);
	});

	it('20px_stays_20', async () => {
		const {webp, edge} = await encodeGameIcon(await testImage(20, 20, 'webp'));
		expect(await sharp(webp).metadata()).toMatchObject({width: 20, height: 20});
		expect(edge).toBe(20);
	});

	it('output_has_no_exif_icc_xmp', async () => {
		const source = await sharp(await testImage(32, 32, 'jpeg'))
			.withMetadata({orientation: 1})
			.withExifMerge({IFD0: {Copyright: 'Valve', Artist: 'someone'}})
			.withIccProfile('p3')
			.withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>')
			.jpeg()
			.toBuffer();
		const sourceMeta = await sharp(source).metadata();
		expect(sourceMeta.exif).toBeDefined();
		expect(sourceMeta.icc).toBeDefined();
		expect(sourceMeta.xmp).toBeDefined();

		const {webp} = await encodeGameIcon(source);
		const meta = await sharp(webp).metadata();
		expect(meta.exif).toBeUndefined();
		expect(meta.icc).toBeUndefined();
		expect(meta.xmp).toBeUndefined();
		for (const chunk of ['EXIF', 'ICCP', 'XMP ']) {
			expect(webp.includes(Buffer.from(chunk, 'latin1')), chunk).toBe(false);
		}
	});

	it('hash_is_first_16_hex_of_sha256_of_output', async () => {
		const {webp, hash} = await encodeGameIcon(await testImage(32, 32, 'png'));
		expect(hash).toMatch(GAME_ICON_HASH_PATTERN);
		expect(hash).toBe(crypto.createHash('sha256').update(webp).digest('hex').slice(0, 16));
	});

	it('same_input_same_hash', async () => {
		const source = await testImage(48, 48, 'jpeg');
		const first = await encodeGameIcon(source);
		const second = await encodeGameIcon(Buffer.from(source));
		expect(second.hash).toBe(first.hash);
		expect(second.webp.equals(first.webp)).toBe(true);
		const other = await encodeGameIcon(await testImage(48, 48, 'png'));
		expect(other.hash).not.toBe(first.hash);
	});

	it('undecodable_bytes_are_refused', async () => {
		await expect(encodeGameIcon(Buffer.from('not an image'))).rejects.toThrow();
	});
});
