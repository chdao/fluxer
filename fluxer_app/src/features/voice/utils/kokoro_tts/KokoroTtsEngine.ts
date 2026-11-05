// SPDX-License-Identifier: AGPL-3.0-or-later

import * as SoundUtils from '@app/features/notification/utils/SoundUtils';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import {chunkPhonemes, phonemesToTokens, textToPhonemes} from '@app/features/voice/utils/kokoro_tts/KokoroTtsPhonemes';
import type {KokoroWorkerMessage, KokoroWorkerRequest} from '@app/features/voice/utils/kokoro_tts/KokoroTtsProtocol';
import type {ElectronAPI} from '@app/types/electron.d';
import {
	NATURAL_TTS_NATIVE_MODEL,
	NATURAL_TTS_WEB_MODEL,
	type NaturalTtsNativeStatus,
	type NaturalTtsVoice,
} from '@fluxer/desktop_ipc/src/NaturalTtsContract';
import {makeAutoObservable, runInAction, when} from 'mobx';

const logger = new Logger('KokoroTtsEngine');
// After a failed model load, wait this long before downloading again.
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;

export type KokoroTtsStatus = 'idle' | 'loading' | 'ready' | 'failed';

interface PendingSynthesis {
	resolve: (samples: Float32Array<ArrayBuffer>) => void;
	reject: (error: Error) => void;
}

export interface KokoroPlayback {
	stop: () => void;
}

type NativeNaturalTtsAPI = Required<
	Pick<ElectronAPI, 'getNaturalTtsStatus' | 'prepareNaturalTts' | 'synthesizeNaturalTts' | 'onNaturalTtsStatus'>
>;

// The desktop app runs the model natively in its main process; elsewhere a WebAssembly worker does.
function getNativeApi(): NativeNaturalTtsAPI | null {
	const api = getElectronAPI();
	if (!api?.getNaturalTtsStatus || !api.prepareNaturalTts || !api.synthesizeNaturalTts || !api.onNaturalTtsStatus) {
		return null;
	}
	return api as NativeNaturalTtsAPI;
}

function concatSamples(pieces: ReadonlyArray<Float32Array>): Float32Array<ArrayBuffer> {
	const samples = new Float32Array(pieces.reduce((total, piece) => total + piece.length, 0));
	let offset = 0;
	for (const piece of pieces) {
		samples.set(piece, offset);
		offset += piece.length;
	}
	return samples;
}

class KokoroTtsEngine {
	status: KokoroTtsStatus = 'idle';
	downloadedBytes = 0;
	totalBytes = NATURAL_TTS_WEB_MODEL.size;
	private worker: Worker | null = null;
	private nativeSubscribed = false;
	private nextRequestId = 0;
	private generation = 0;
	private failedAt = 0;
	private readonly pending = new Map<number, PendingSynthesis>();

	constructor() {
		makeAutoObservable<this, 'worker' | 'pending'>(this, {worker: false, pending: false}, {autoBind: true});
	}

	get downloadProgress(): number {
		return this.totalBytes > 0 ? Math.min(1, this.downloadedBytes / this.totalBytes) : 0;
	}

	// The size of the model this device downloads.
	getModelSize(): number {
		return getNativeApi() ? NATURAL_TTS_NATIVE_MODEL.size : NATURAL_TTS_WEB_MODEL.size;
	}

	isSupported(): boolean {
		if (getNativeApi()) return true;
		return (
			typeof Worker !== 'undefined' &&
			typeof WebAssembly !== 'undefined' &&
			typeof crypto !== 'undefined' &&
			crypto.subtle != null
		);
	}

	isReady(): boolean {
		return this.status === 'ready';
	}

	// Resolves true once the model is loaded, or false if it fails or takes longer than the timeout.
	async waitUntilReady(timeoutMs: number): Promise<boolean> {
		try {
			await when(() => this.status === 'ready' || this.status === 'failed', {timeout: timeoutMs});
		} catch {
			return false;
		}
		return this.status === 'ready';
	}

	// Starts downloading the model (and the voice) without speaking, unless a recent attempt failed.
	prepare(voiceId: string): void {
		if (!this.isSupported()) return;
		const native = getNativeApi();
		if (native) {
			this.subscribeToNativeStatus(native);
			if (this.status === 'failed' && Date.now() - this.failedAt < RETRY_AFTER_FAILURE_MS) return;
			void native.prepareNaturalTts(voiceId).catch((error) => logger.warn('Natural voice prepare failed', error));
			return;
		}
		if (this.status === 'failed' && Date.now() - this.failedAt < RETRY_AFTER_FAILURE_MS) return;
		this.postToWorker({type: 'prepare', voiceId});
	}

	synthesize(text: string, voice: NaturalTtsVoice, speed: number): Promise<Float32Array<ArrayBuffer>> {
		const native = getNativeApi();
		if (native) return this.synthesizeNatively(native, text, voice, speed);
		const requestId = ++this.nextRequestId;
		return new Promise<Float32Array<ArrayBuffer>>((resolve, reject) => {
			this.pending.set(requestId, {resolve, reject});
			this.postToWorker({type: 'synthesize', requestId, text, voiceId: voice.id, language: voice.language, speed});
		});
	}

	cancelAll(): void {
		this.generation += 1;
		if (this.worker !== null) {
			this.worker.postMessage({type: 'cancel', upToRequestId: this.nextRequestId} satisfies KokoroWorkerRequest);
		}
		this.rejectPending(new Error('cancelled'));
	}

	private async synthesizeNatively(
		native: NativeNaturalTtsAPI,
		text: string,
		voice: NaturalTtsVoice,
		speed: number,
	): Promise<Float32Array<ArrayBuffer>> {
		const generation = this.generation;
		const {phonemize} = await import('phonemizer');
		const phonemes = await textToPhonemes(text, voice.language, phonemize);
		const pieces: Array<Float32Array> = [];
		for (const chunk of chunkPhonemes(phonemes)) {
			const tokens = phonemesToTokens(chunk);
			if (tokens.length <= 2) continue;
			const samples = await native.synthesizeNaturalTts({tokens, voiceId: voice.id, speed});
			if (generation !== this.generation) throw new Error('cancelled');
			pieces.push(samples);
		}
		return concatSamples(pieces);
	}

	private subscribeToNativeStatus(native: NativeNaturalTtsAPI): void {
		if (this.nativeSubscribed) return;
		this.nativeSubscribed = true;
		this.totalBytes = NATURAL_TTS_NATIVE_MODEL.size;
		native.onNaturalTtsStatus(this.applyNativeStatus);
		void native.getNaturalTtsStatus().then(this.applyNativeStatus, () => undefined);
	}

	private applyNativeStatus(status: NaturalTtsNativeStatus): void {
		switch (status.state) {
			case 'idle':
				return;
			case 'loading':
				this.status = 'loading';
				this.downloadedBytes = status.loadedBytes;
				this.totalBytes = status.totalBytes;
				return;
			case 'ready':
				this.status = 'ready';
				this.downloadedBytes = this.totalBytes;
				return;
			case 'failed':
				logger.warn('Natural voice model failed to load', status.message);
				this.markFailed();
				return;
		}
	}

	private postToWorker(request: KokoroWorkerRequest): void {
		const worker = this.ensureWorker();
		if (this.status === 'idle' || this.status === 'failed') this.status = 'loading';
		worker.postMessage(request);
	}

	private ensureWorker(): Worker {
		if (this.worker === null) {
			const worker = new Worker(new URL('./KokoroTtsWorker.ts', import.meta.url), {type: 'module'});
			worker.addEventListener('message', (event: MessageEvent<KokoroWorkerMessage>) => this.handleMessage(event.data));
			worker.addEventListener('error', (event) => {
				logger.error('Kokoro TTS worker crashed', event.message);
				this.handleWorkerFailure(worker);
			});
			this.worker = worker;
		}
		return this.worker;
	}

	private handleWorkerFailure(worker: Worker): void {
		worker.terminate();
		if (this.worker === worker) this.worker = null;
		this.markFailed();
		this.rejectPending(new Error('Kokoro TTS worker stopped'));
	}

	private markFailed(): void {
		this.status = 'failed';
		this.failedAt = Date.now();
		this.downloadedBytes = 0;
	}

	private rejectPending(error: Error): void {
		const pending = [...this.pending.values()];
		this.pending.clear();
		for (const entry of pending) entry.reject(error);
	}

	private handleMessage(message: KokoroWorkerMessage): void {
		runInAction(() => {
			switch (message.type) {
				case 'progress':
					this.downloadedBytes = message.loadedBytes;
					return;
				case 'ready':
					this.status = 'ready';
					this.downloadedBytes = this.totalBytes;
					return;
				case 'audio': {
					const entry = this.pending.get(message.requestId);
					this.pending.delete(message.requestId);
					entry?.resolve(message.samples);
					return;
				}
				case 'error': {
					if (message.requestId === null) {
						logger.warn('Kokoro TTS model failed to load', message.message);
						this.markFailed();
						return;
					}
					const entry = this.pending.get(message.requestId);
					this.pending.delete(message.requestId);
					entry?.reject(new Error(message.message));
					return;
				}
			}
		});
	}
}

export async function playKokoroSamples(
	samples: Float32Array<ArrayBuffer>,
	sampleRate: number,
	onEnded: () => void,
): Promise<KokoroPlayback | null> {
	let context: AudioContext;
	try {
		context = await SoundUtils.acquireOutputAudioContext();
	} catch (error) {
		logger.debug('Failed to acquire audio context for Kokoro TTS', error);
		onEnded();
		return null;
	}
	if (context.state === 'suspended' || samples.length === 0) {
		onEnded();
		return null;
	}
	const buffer = context.createBuffer(1, samples.length, sampleRate);
	buffer.copyToChannel(samples, 0);
	const source = context.createBufferSource();
	source.buffer = buffer;
	source.connect(context.destination);
	const cleanup = () => {
		try {
			source.disconnect();
		} catch {}
	};
	source.onended = () => {
		cleanup();
		onEnded();
	};
	source.start();
	return {
		stop: () => {
			source.onended = null;
			try {
				source.stop();
			} catch {}
			cleanup();
		},
	};
}

export default new KokoroTtsEngine();
