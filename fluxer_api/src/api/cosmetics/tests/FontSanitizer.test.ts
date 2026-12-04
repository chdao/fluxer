// SPDX-License-Identifier: AGPL-3.0-or-later

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {FontSanitizerUnavailableError, OTS_SANITIZE_BINARY, runOtsSanitize} from '@app/api/cosmetics/FontSanitizer';
import {validateFont} from '@app/api/cosmetics/FontValidator';
import {loadFixture, withTablePatched} from '@app/api/cosmetics/tests/fonts/corpus';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

const TTF = loadFixture('valid.ttf');
const OTF = loadFixture('valid.otf');

/**
 * The real `ots-sanitize` (installed in the API image). `FLUXER_TEST_OTS_SANITIZE` names another executable with
 * the same arguments, such as a wrapper that runs the image's binary in a container. Without one the OTS tests
 * are skipped; the tests that need no OTS still run.
 */
const OTS_BINARY = process.env.FLUXER_TEST_OTS_SANITIZE || OTS_SANITIZE_BINARY;
const HAS_OTS = spawnSync(OTS_BINARY, ['--version'], {stdio: 'ignore', timeout: 30_000}).status === 0;

/**
 * `valid.ttf` with its glyph data overwritten (composite glyphs naming glyph 65535, the kind of outline that
 * crashes a rasteriser): the sfnt directory is still sound.
 */
function withBrokenGlyf(bytes: Buffer): Buffer {
	return withTablePatched(bytes, 'glyf', (data) => data.fill(0xff));
}

/** `valid.ttf` with `loca` offsets that go backwards. */
function withBrokenLoca(bytes: Buffer): Buffer {
	return withTablePatched(bytes, 'loca', (data) => {
		for (let at = 0; at + 1 < data.length; at += 2) data.writeUInt16BE((data.length - at) & 0xffff, at);
	});
}

/** `valid.otf` with its CFF INDEXes overwritten: the sfnt directory is still sound. */
function withBrokenCff(bytes: Buffer): Buffer {
	return withTablePatched(bytes, 'CFF ', (data) => data.fill(0xff, 4));
}

describe.skipIf(!HAS_OTS)('runOtsSanitize with ots-sanitize', () => {
	const run = (bytes: Buffer) => runOtsSanitize(bytes, {binary: OTS_BINARY, timeoutMs: 30_000});

	it('sanitises_valid_ttf_and_otf_into_fonts_that_still_pass_the_rules', async () => {
		for (const [bytes, family, format] of [
			[TTF, 'Noto Sans', 'ttf'],
			[OTF, 'Noto Sans CFF', 'otf'],
		] as const) {
			const result = await run(bytes);
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(result.bytes.length).toBeGreaterThan(0);
			expect(validateFont(result.bytes, [])).toEqual({ok: true, family, format, numGlyphs: 96});
		}
	});

	it('refuses_corrupt_outlines_the_validator_cannot_see', async () => {
		for (const corrupt of [withBrokenGlyf(TTF), withBrokenLoca(TTF), withBrokenCff(OTF)]) {
			expect(validateFont(corrupt, []).ok).toBe(true);
			const result = await run(corrupt);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.detail).not.toBe('');
		}
	});

	it('refuses_a_truncated_file', async () => {
		const result = await run(TTF.subarray(0, 3000));
		expect(result.ok).toBe(false);
	});
});

describe('runOtsSanitize without ots-sanitize', () => {
	let scripts: string;

	beforeAll(async () => {
		scripts = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fluxer-ots-test-'));
	});

	afterAll(async () => {
		await fs.promises.rm(scripts, {recursive: true, force: true});
	});

	async function script(name: string, body: string): Promise<string> {
		const file = path.join(scripts, name);
		await fs.promises.writeFile(file, `#!/bin/sh\n${body}\n`, {mode: 0o700});
		return file;
	}

	it('throws_when_the_binary_is_missing', async () => {
		await expect(runOtsSanitize(TTF, {binary: path.join(scripts, 'no-such-ots')})).rejects.toBeInstanceOf(
			FontSanitizerUnavailableError,
		);
	});

	it.skipIf(process.platform === 'win32')('refuses_when_the_run_passes_the_timeout', async () => {
		const binary = await script('slow-ots', 'exec sleep 10');
		const started = Date.now();
		const result = await runOtsSanitize(TTF, {binary, timeoutMs: 200});
		expect(result).toEqual({ok: false, detail: 'ots-sanitize ran past 200 ms'});
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it.skipIf(process.platform === 'win32')('refuses_on_a_nonzero_exit_and_keeps_the_message', async () => {
		const binary = await script('failing-ots', 'echo "ERROR: glyf: bad outline" >&2; exit 1');
		expect(await runOtsSanitize(TTF, {binary})).toEqual({ok: false, detail: 'ERROR: glyf: bad outline'});
	});

	it.skipIf(process.platform === 'win32')('refuses_when_no_font_is_written', async () => {
		const binary = await script('silent-ots', 'exit 0');
		expect(await runOtsSanitize(TTF, {binary})).toEqual({ok: false, detail: 'ots-sanitize wrote no font'});
	});

	it.skipIf(process.platform === 'win32')('returns_the_written_file_and_removes_its_directory', async () => {
		// Copies the input to the output and records the directory it ran in.
		const seen = path.join(scripts, 'seen-dir');
		const binary = await script('copy-ots', `cp "$1" "$2" && printf 'X' >> "$2" && dirname "$1" > "${seen}"`);
		const result = await runOtsSanitize(TTF, {binary});
		expect(result).toEqual({ok: true, bytes: Buffer.concat([TTF, Buffer.from('X')])});
		const directory = (await fs.promises.readFile(seen, 'utf8')).trim();
		expect(path.basename(directory)).toMatch(/^fluxer-ots-/);
		expect(fs.existsSync(directory)).toBe(false);
	});
});
