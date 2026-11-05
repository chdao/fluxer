// SPDX-License-Identifier: AGPL-3.0-or-later

import {resolveWorkerAssetUrl} from '@app/features/platform/utils/WorkerAssetUrl';
import {chunkPhonemes, phonemesToTokens, textToPhonemes} from '@app/features/voice/utils/kokoro_tts/KokoroTtsPhonemes';
import type {
	KokoroSynthesizeRequest,
	KokoroWorkerMessage,
	KokoroWorkerRequest,
} from '@app/features/voice/utils/kokoro_tts/KokoroTtsProtocol';
import {
	findNaturalTtsVoice,
	getNaturalTtsVoiceAsset,
	NATURAL_TTS_SAMPLE_RATE,
	NATURAL_TTS_STYLE_DIM,
	NATURAL_TTS_STYLE_ROWS,
	NATURAL_TTS_WEB_MODEL,
	type NaturalTtsAsset,
	type NaturalTtsVoice,
} from '@fluxer/desktop_ipc/src/NaturalTtsContract';
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm';
import type * as OrtNamespace from 'onnxruntime-web/webgpu';

type KokoroOrtModule = typeof OrtNamespace;
type KokoroWorkerScope = DedicatedWorkerGlobalScope;

function requireKokoroWorkerScope(value: unknown): asserts value is KokoroWorkerScope {
	if (typeof value !== 'object' || value == null) {
		throw new Error('Kokoro TTS worker global scope is unavailable');
	}
	if (!('postMessage' in value) || typeof value.postMessage !== 'function') {
		throw new Error('Kokoro TTS worker global scope cannot post messages');
	}
	if (!('addEventListener' in value) || typeof value.addEventListener !== 'function') {
		throw new Error('Kokoro TTS worker global scope cannot receive messages');
	}
}

requireKokoroWorkerScope(self);
const workerScope = self;
__webpack_base_uri__ = workerScope.location.href;

// Bump when the pinned model revision changes so stale files are not kept forever.
const ASSET_CACHE_NAME = 'fluxer-kokoro-tts-v1';
const MIN_SPEED = 0.5;
const MAX_SPEED = 2;

interface KokoroRuntime {
	readonly ort: KokoroOrtModule;
	readonly session: OrtNamespace.InferenceSession;
}

let runtime: Promise<KokoroRuntime> | null = null;
const voiceStyles = new Map<string, Promise<Float32Array>>();
const queue: Array<KokoroSynthesizeRequest> = [];
let processing = false;
let cancelledUpToRequestId = 0;

function post(message: KokoroWorkerMessage, transfer: Array<Transferable> = []): void {
	workerScope.postMessage(message, transfer);
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function toHex(buffer: ArrayBuffer): string {
	return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function openAssetCache(): Promise<Cache | null> {
	try {
		return await caches.open(ASSET_CACHE_NAME);
	} catch {
		return null;
	}
}

async function readBody(
	response: Response,
	asset: NaturalTtsAsset,
	onProgress?: (loadedBytes: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!response.body) throw new Error('Kokoro TTS asset response has no body');
	const bytes = new Uint8Array(asset.size);
	const reader = response.body.getReader();
	let loaded = 0;
	for (;;) {
		const {done, value} = await reader.read();
		if (done) break;
		if (loaded + value.byteLength > asset.size) {
			await reader.cancel();
			throw new Error('Kokoro TTS asset is larger than expected');
		}
		bytes.set(value, loaded);
		loaded += value.byteLength;
		onProgress?.(loaded);
	}
	if (loaded !== asset.size) throw new Error('Kokoro TTS asset download was incomplete');
	return bytes;
}

async function fetchAsset(
	asset: NaturalTtsAsset,
	onProgress?: (loadedBytes: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
	const cache = await openAssetCache();
	const cached = await cache?.match(asset.url).catch(() => undefined);
	if (cached) {
		const bytes = new Uint8Array(await cached.arrayBuffer());
		// Cached copies were hash-checked before they were stored.
		if (bytes.byteLength === asset.size) {
			onProgress?.(asset.size);
			return bytes;
		}
		await cache?.delete(asset.url).catch(() => false);
	}
	const response = await fetch(asset.url, {credentials: 'omit', referrerPolicy: 'no-referrer'});
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`Kokoro TTS asset request failed with status ${response.status}`);
	}
	const bytes = await readBody(response, asset, onProgress);
	const digest = toHex(await crypto.subtle.digest('SHA-256', bytes));
	if (digest !== asset.sha256) throw new Error('Kokoro TTS asset failed its integrity check');
	await cache?.put(asset.url, new Response(bytes)).catch(() => undefined);
	return bytes;
}

function resolveOrtThreadCount(): number {
	if (!globalThis.crossOriginIsolated) return 1;
	const hardwareConcurrency = navigator.hardwareConcurrency;
	if (!Number.isSafeInteger(hardwareConcurrency) || hardwareConcurrency < 1) return 1;
	return Math.min(4, hardwareConcurrency);
}

async function createRuntime(): Promise<KokoroRuntime> {
	const [ort, modelBytes] = await Promise.all([
		import('onnxruntime-web/webgpu'),
		fetchAsset(NATURAL_TTS_WEB_MODEL, (loadedBytes) =>
			post({type: 'progress', loadedBytes, totalBytes: NATURAL_TTS_WEB_MODEL.size}),
		),
	]);
	ort.env.wasm.wasmPaths = {wasm: resolveWorkerAssetUrl(ortWasmUrl)};
	ort.env.wasm.proxy = false;
	ort.env.wasm.numThreads = resolveOrtThreadCount();
	ort.env.logLevel = 'error';
	const session = await ort.InferenceSession.create(modelBytes, {
		executionProviders: ['wasm'],
		graphOptimizationLevel: 'all',
	});
	return {ort, session};
}

function loadRuntime(): Promise<KokoroRuntime> {
	if (runtime === null) {
		const loading = createRuntime();
		runtime = loading;
		loading.then(
			() => post({type: 'ready'}),
			(error) => {
				if (runtime === loading) runtime = null;
				post({type: 'error', requestId: null, message: describeError(error)});
			},
		);
	}
	return runtime;
}

function loadVoiceStyles(voice: NaturalTtsVoice): Promise<Float32Array> {
	let styles = voiceStyles.get(voice.id);
	if (!styles) {
		const loading = fetchAsset(getNaturalTtsVoiceAsset(voice)).then(
			(bytes) => new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT),
		);
		styles = loading;
		voiceStyles.set(voice.id, loading);
		loading.catch(() => {
			if (voiceStyles.get(voice.id) === loading) voiceStyles.delete(voice.id);
		});
	}
	return styles;
}

function isCancelled(request: KokoroSynthesizeRequest): boolean {
	return request.requestId <= cancelledUpToRequestId;
}

async function synthesize(request: KokoroSynthesizeRequest): Promise<Float32Array<ArrayBuffer> | null> {
	const voice = findNaturalTtsVoice(request.voiceId);
	if (!voice) throw new Error(`Unknown Kokoro voice ${request.voiceId}`);
	const [{ort, session}, styles, {phonemize}] = await Promise.all([
		loadRuntime(),
		loadVoiceStyles(voice),
		import('phonemizer'),
	]);
	const phonemes = await textToPhonemes(request.text, request.language, phonemize);
	const speed = Math.min(MAX_SPEED, Math.max(MIN_SPEED, request.speed));
	const pieces: Array<Float32Array> = [];
	for (const chunk of chunkPhonemes(phonemes)) {
		if (isCancelled(request)) return null;
		const tokens = BigInt64Array.from(phonemesToTokens(chunk), (id) => BigInt(id));
		const phonemeCount = tokens.length - 2;
		if (phonemeCount <= 0) continue;
		const row = Math.min(phonemeCount, NATURAL_TTS_STYLE_ROWS - 1) * NATURAL_TTS_STYLE_DIM;
		const outputs = await session.run({
			input_ids: new ort.Tensor('int64', tokens, [1, tokens.length]),
			style: new ort.Tensor('float32', styles.slice(row, row + NATURAL_TTS_STYLE_DIM), [1, NATURAL_TTS_STYLE_DIM]),
			speed: new ort.Tensor('float32', Float32Array.of(speed), [1]),
		});
		const waveform = outputs.waveform?.data;
		if (!(waveform instanceof Float32Array)) throw new Error('Kokoro TTS model produced no waveform');
		pieces.push(waveform);
	}
	const samples = new Float32Array(pieces.reduce((total, piece) => total + piece.length, 0));
	let offset = 0;
	for (const piece of pieces) {
		samples.set(piece, offset);
		offset += piece.length;
	}
	return samples;
}

async function drainQueue(): Promise<void> {
	if (processing) return;
	processing = true;
	try {
		for (let request = queue.shift(); request; request = queue.shift()) {
			if (isCancelled(request)) continue;
			try {
				const samples = await synthesize(request);
				if (samples === null || isCancelled(request)) continue;
				post({type: 'audio', requestId: request.requestId, samples, sampleRate: NATURAL_TTS_SAMPLE_RATE}, [
					samples.buffer,
				]);
			} catch (error) {
				post({type: 'error', requestId: request.requestId, message: describeError(error)});
			}
		}
	} finally {
		processing = false;
	}
}

function handleRequest(request: KokoroWorkerRequest): void {
	switch (request.type) {
		case 'synthesize':
			queue.push(request);
			void drainQueue();
			return;
		case 'prepare': {
			const voice = findNaturalTtsVoice(request.voiceId);
			void loadRuntime().catch(() => undefined);
			if (voice) void loadVoiceStyles(voice).catch(() => undefined);
			return;
		}
		case 'cancel':
			cancelledUpToRequestId = Math.max(cancelledUpToRequestId, request.upToRequestId);
			return;
	}
}

workerScope.addEventListener('message', (event: MessageEvent<KokoroWorkerRequest>) => {
	handleRequest(event.data);
});
