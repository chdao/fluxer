// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The OpenType Sanitizer step of a font upload (charles/fluxer-native#1495). After the sfnt checks of
 * `FontValidator` pass, the file goes through `ots-sanitize` (the sanitiser Chrome and Firefox run on web fonts),
 * which parses every table it knows, outlines included (`glyf`/`loca`, `CFF `), and writes a rebuilt font with
 * the tables it could not vouch for dropped. That rebuilt file is what the instance stores. A font OTS refuses is
 * refused.
 *
 * The binary comes from the Debian package `opentype-sanitizer` in the API image (`fluxer_api/Dockerfile`). The
 * bytes go through a private temporary directory, and the run is killed after `OTS_SANITIZE_TIMEOUT_MS`.
 */

import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const OTS_SANITIZE_BINARY = 'ots-sanitize';
/** A 1 MiB font takes OTS milliseconds; anything near this is a pathological file. */
export const OTS_SANITIZE_TIMEOUT_MS = 10_000;
/** OTS prints a line or two; a flood of output is treated like a refusal, not buffered. */
const OUTPUT_LIMIT_BYTES = 64 * 1024;
/** How much of OTS's message goes into the log. */
const DETAIL_LIMIT_CHARS = 500;

export type FontSanitization = {ok: true; bytes: Buffer} | {ok: false; detail: string};

export type FontSanitizer = (bytes: Buffer) => Promise<FontSanitization>;

export interface OtsSanitizeOptions {
	/** The executable; `ots-sanitize` on `PATH` by default. */
	binary?: string;
	timeoutMs?: number;
}

/** Thrown when the sanitiser cannot run at all (binary missing, temp dir unwritable): the upload fails closed. */
export class FontSanitizerUnavailableError extends Error {
	constructor(message: string, options?: {cause?: unknown}) {
		super(message, options);
		this.name = 'FontSanitizerUnavailableError';
	}
}

interface ExecOutcome {
	error: (Error & {code?: string | number | null; killed?: boolean; signal?: NodeJS.Signals | null}) | null;
	stdout: string;
	stderr: string;
}

function run(binary: string, args: Array<string>, timeoutMs: number): Promise<ExecOutcome> {
	return new Promise((resolve) => {
		execFile(
			binary,
			args,
			{timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: OUTPUT_LIMIT_BYTES, encoding: 'utf8', windowsHide: true},
			(error, stdout, stderr) => resolve({error, stdout, stderr}),
		);
	});
}

function detailOf(outcome: ExecOutcome, fallback: string): string {
	const text = `${outcome.stderr}\n${outcome.stdout}`.replace(/\s+/gu, ' ').trim();
	return (text || fallback).slice(0, DETAIL_LIMIT_CHARS);
}

/**
 * Runs `ots-sanitize <in> <out>` on `bytes`. Resolves `{ok: false}` when OTS refuses the font, crashes, floods
 * its output or runs past the timeout; throws `FontSanitizerUnavailableError` when it cannot be started.
 */
export async function runOtsSanitize(bytes: Buffer, options: OtsSanitizeOptions = {}): Promise<FontSanitization> {
	const binary = options.binary ?? OTS_SANITIZE_BINARY;
	const timeoutMs = options.timeoutMs ?? OTS_SANITIZE_TIMEOUT_MS;
	let directory: string;
	try {
		directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fluxer-ots-'));
	} catch (error) {
		throw new FontSanitizerUnavailableError('Could not create a temporary directory for ots-sanitize', {cause: error});
	}
	try {
		const input = path.join(directory, 'upload.font');
		const output = path.join(directory, 'sanitized.font');
		await fs.promises.writeFile(input, bytes, {mode: 0o600});
		const outcome = await run(binary, [input, output], timeoutMs);
		const {error} = outcome;
		if (error) {
			if (error.code === 'ENOENT' || error.code === 'EACCES') {
				throw new FontSanitizerUnavailableError(`Could not run ${binary}`, {cause: error});
			}
			if (error.killed && error.signal === 'SIGKILL' && error.code === null) {
				return {ok: false, detail: `ots-sanitize ran past ${timeoutMs} ms`};
			}
			if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
				return {ok: false, detail: 'ots-sanitize printed more than the output limit'};
			}
			const how = error.signal ? `was killed by ${error.signal}` : `exited with ${String(error.code)}`;
			return {ok: false, detail: detailOf(outcome, `ots-sanitize ${how}`)};
		}
		const sanitized = await fs.promises.readFile(output).catch(() => null);
		if (!sanitized || sanitized.length === 0) {
			return {ok: false, detail: detailOf(outcome, 'ots-sanitize wrote no font')};
		}
		return {ok: true, bytes: sanitized};
	} finally {
		await fs.promises.rm(directory, {recursive: true, force: true}).catch(() => {});
	}
}

let injectedSanitizer: FontSanitizer | undefined;

/** Tests replace the sanitiser here (`undefined` restores `ots-sanitize`). */
export function setInjectedFontSanitizer(sanitizer: FontSanitizer | undefined): void {
	injectedSanitizer = sanitizer;
}

export function sanitizeFont(bytes: Buffer): Promise<FontSanitization> {
	return injectedSanitizer ? injectedSanitizer(bytes) : runOtsSanitize(bytes);
}
