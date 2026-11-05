// SPDX-License-Identifier: AGPL-3.0-or-later

// Native engine for the natural text-to-speech voice: the renderer turns text into phoneme ids,
// and this runs the Kokoro model on onnxruntime-node's multi-threaded CPU runtime.

import crypto from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {ReadableStream as NodeReadableStream} from 'node:stream/web';
import {errorMessage} from '@electron/common/ErrorMessage';
import {
	findNaturalTtsVoice,
	getNaturalTtsVoiceAsset,
	NATURAL_TTS_CHANNELS,
	NATURAL_TTS_NATIVE_MODEL,
	NATURAL_TTS_STYLE_DIM,
	NATURAL_TTS_STYLE_ROWS,
	type NaturalTtsAsset,
	type NaturalTtsNativeStatus,
	type NaturalTtsSynthesizeRequest,
	type NaturalTtsVoice,
} from '@fluxer/desktop_ipc/src/NaturalTtsContract';
import {app, BrowserWindow} from 'electron';
import log from 'electron-log';
import type * as Ort from 'onnxruntime-node';

const MAX_TOKENS = NATURAL_TTS_STYLE_ROWS + 1;
const MIN_SPEED = 0.5;
const MAX_SPEED = 2;
const PROGRESS_INTERVAL_MS = 250;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;

type OrtModule = typeof Ort;

interface NaturalTtsRuntime {
	readonly ort: OrtModule;
	readonly session: Ort.InferenceSession;
}

let status: NaturalTtsNativeStatus = {state: 'idle'};
let runtime: Promise<NaturalTtsRuntime> | null = null;
let failedAt = 0;
const voiceStyles = new Map<string, Promise<Float32Array>>();
// One inference at a time; each uses several threads already.
let inferenceQueue: Promise<unknown> = Promise.resolve();

function assetDirectory(): string {
	return path.join(app.getPath('userData'), 'natural-tts');
}

function setStatus(next: NaturalTtsNativeStatus): void {
	status = next;
	for (const window of BrowserWindow.getAllWindows()) {
		if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
		window.webContents.send(NATURAL_TTS_CHANNELS.statusChanged, status);
	}
}

export function getNaturalTtsStatus(): NaturalTtsNativeStatus {
	return status;
}

async function fileHasSize(filePath: string, size: number): Promise<boolean> {
	try {
		return (await fs.promises.stat(filePath)).size === size;
	} catch {
		return false;
	}
}

// Downloads an asset next to its final path and only moves it into place once its hash matches,
// so a file at the final path has already been verified.
async function ensureAsset(asset: NaturalTtsAsset, onProgress?: (loadedBytes: number) => void): Promise<string> {
	const directory = assetDirectory();
	const target = path.join(directory, `${asset.sha256}${path.extname(new URL(asset.url).pathname)}`);
	if (await fileHasSize(target, asset.size)) return target;
	await fs.promises.mkdir(directory, {recursive: true});
	const partial = `${target}.${process.pid}.part`;
	const response = await fetch(asset.url, {redirect: 'follow'});
	if (!response.ok || !response.body) {
		throw new Error(`Natural voice download failed with status ${response.status}`);
	}
	const hash = crypto.createHash('sha256');
	let loaded = 0;
	const meter = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			loaded += chunk.byteLength;
			if (loaded > asset.size) {
				callback(new Error('Natural voice download is larger than expected'));
				return;
			}
			hash.update(chunk);
			onProgress?.(loaded);
			callback(null, chunk);
		},
	});
	try {
		await pipeline(
			Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
			meter,
			fs.createWriteStream(partial),
		);
		if (loaded !== asset.size) throw new Error('Natural voice download was incomplete');
		if (hash.digest('hex') !== asset.sha256) throw new Error('Natural voice download failed its integrity check');
		await fs.promises.rename(partial, target);
	} catch (error) {
		await fs.promises.rm(partial, {force: true});
		throw error;
	}
	return target;
}

function resolveThreadCount(): number {
	return Math.max(1, Math.min(4, os.availableParallelism() - 1));
}

async function createRuntime(): Promise<NaturalTtsRuntime> {
	const ort = createRequire(import.meta.url)('onnxruntime-node') as OrtModule;
	const totalBytes = NATURAL_TTS_NATIVE_MODEL.size;
	// Only report progress while downloading; loading an already downloaded model takes about a second.
	let lastProgressAt = 0;
	const modelPath = await ensureAsset(NATURAL_TTS_NATIVE_MODEL, (loadedBytes) => {
		const now = Date.now();
		if (now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
		lastProgressAt = now;
		setStatus({state: 'loading', loadedBytes, totalBytes});
	});
	const session = await ort.InferenceSession.create(modelPath, {
		executionProviders: ['cpu'],
		graphOptimizationLevel: 'all',
		intraOpNumThreads: resolveThreadCount(),
	});
	return {ort, session};
}

function loadRuntime(): Promise<NaturalTtsRuntime> {
	if (runtime === null) {
		const loading = createRuntime();
		runtime = loading;
		loading.then(
			() => setStatus({state: 'ready'}),
			(error) => {
				if (runtime === loading) runtime = null;
				failedAt = Date.now();
				log.warn('[NaturalTts] Failed to load the natural voice model:', errorMessage(error));
				setStatus({state: 'failed', message: errorMessage(error)});
			},
		);
	}
	return runtime;
}

function loadVoiceStyles(voice: NaturalTtsVoice): Promise<Float32Array> {
	let styles = voiceStyles.get(voice.id);
	if (!styles) {
		const loading = ensureAsset(getNaturalTtsVoiceAsset(voice)).then(async (filePath) => {
			const bytes = await fs.promises.readFile(filePath);
			return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
		});
		styles = loading;
		voiceStyles.set(voice.id, loading);
		loading.catch(() => {
			if (voiceStyles.get(voice.id) === loading) voiceStyles.delete(voice.id);
		});
	}
	return styles;
}

export function prepareNaturalTts(voiceId: unknown): void {
	if (status.state === 'failed' && Date.now() - failedAt < RETRY_AFTER_FAILURE_MS) return;
	void loadRuntime().catch(() => undefined);
	const voice = typeof voiceId === 'string' ? findNaturalTtsVoice(voiceId) : null;
	if (voice) void loadVoiceStyles(voice).catch(() => undefined);
}

function parseRequest(value: unknown): {tokens: BigInt64Array; voice: NaturalTtsVoice; speed: number} {
	if (!value || typeof value !== 'object') throw new Error('Invalid natural voice request');
	const request = value as Partial<NaturalTtsSynthesizeRequest>;
	const voice = typeof request.voiceId === 'string' ? findNaturalTtsVoice(request.voiceId) : null;
	if (!voice) throw new Error('Unknown natural voice');
	const tokens = request.tokens;
	if (
		!Array.isArray(tokens) ||
		tokens.length < 3 ||
		tokens.length > MAX_TOKENS ||
		!tokens.every((token) => Number.isInteger(token) && token >= 0 && token < 256)
	) {
		throw new Error('Invalid natural voice tokens');
	}
	const speed = typeof request.speed === 'number' && Number.isFinite(request.speed) ? request.speed : 1;
	return {
		tokens: BigInt64Array.from(tokens, (token) => BigInt(token)),
		voice,
		speed: Math.min(MAX_SPEED, Math.max(MIN_SPEED, speed)),
	};
}

export async function synthesizeNaturalTts(value: unknown): Promise<Float32Array> {
	const {tokens, voice, speed} = parseRequest(value);
	const [{ort, session}, styles] = await Promise.all([loadRuntime(), loadVoiceStyles(voice)]);
	const row = Math.min(tokens.length - 2, NATURAL_TTS_STYLE_ROWS - 1) * NATURAL_TTS_STYLE_DIM;
	const run = inferenceQueue.then(() =>
		session.run({
			input_ids: new ort.Tensor('int64', tokens, [1, tokens.length]),
			style: new ort.Tensor('float32', styles.slice(row, row + NATURAL_TTS_STYLE_DIM), [1, NATURAL_TTS_STYLE_DIM]),
			speed: new ort.Tensor('float32', Float32Array.of(speed), [1]),
		}),
	);
	inferenceQueue = run.catch(() => undefined);
	const outputs = await run;
	const waveform = outputs.waveform?.data;
	if (!(waveform instanceof Float32Array)) throw new Error('Natural voice model produced no waveform');
	return waveform;
}
