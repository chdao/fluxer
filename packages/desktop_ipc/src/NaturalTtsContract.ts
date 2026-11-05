// SPDX-License-Identifier: AGPL-3.0-or-later

// Kokoro-82M text-to-speech assets, shared by the web engine (renderer) and the native engine
// (desktop main process). Every file is pinned to a revision and checked against its SHA-256.

const KOKORO_BASE_URL =
	'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231';

export const NATURAL_TTS_SAMPLE_RATE = 24000;
export const NATURAL_TTS_STYLE_DIM = 256;
export const NATURAL_TTS_STYLE_ROWS = 510;

export interface NaturalTtsAsset {
	readonly url: string;
	readonly size: number;
	readonly sha256: string;
}

// Quantised for the single-threaded WebAssembly engine.
export const NATURAL_TTS_WEB_MODEL: NaturalTtsAsset = Object.freeze({
	url: `${KOKORO_BASE_URL}/onnx/model_quantized.onnx`,
	size: 92361116,
	sha256: 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478',
});

// Full precision: on a native multi-threaded runtime this is about three times faster than the quantised model.
export const NATURAL_TTS_NATIVE_MODEL: NaturalTtsAsset = Object.freeze({
	url: `${KOKORO_BASE_URL}/onnx/model.onnx`,
	size: 325532232,
	sha256: '8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb',
});

export type NaturalTtsLanguage = 'en-us' | 'en-gb';

export interface NaturalTtsVoice {
	readonly id: string;
	readonly name: string;
	readonly language: NaturalTtsLanguage;
	readonly sha256: string;
}

// Ordered best first within each accent, following the upstream voice grades.
export const NATURAL_TTS_VOICES: ReadonlyArray<NaturalTtsVoice> = Object.freeze([
	{
		id: 'af_heart',
		name: 'Heart',
		language: 'en-us',
		sha256: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b',
	},
	{
		id: 'af_bella',
		name: 'Bella',
		language: 'en-us',
		sha256: 'f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b',
	},
	{
		id: 'af_nicole',
		name: 'Nicole',
		language: 'en-us',
		sha256: 'cd2191ab31b914ed7b318416b0e4440fdf392ddad9106a060819aa600a64f59a',
	},
	{
		id: 'af_sarah',
		name: 'Sarah',
		language: 'en-us',
		sha256: '4409fbc125afabacc615d94db5398d847006a737b0247d6892b7a9a0007a2f0a',
	},
	{
		id: 'af_kore',
		name: 'Kore',
		language: 'en-us',
		sha256: '9be5221b6a941c04b561959b8ff0b06e809444dcc4ab7e75a7b23606f691819e',
	},
	{
		id: 'am_michael',
		name: 'Michael',
		language: 'en-us',
		sha256: '1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1',
	},
	{
		id: 'am_fenrir',
		name: 'Fenrir',
		language: 'en-us',
		sha256: 'c27989f741f7ee34d273a39d8a595cc0837d35f5ced9a29b7cc162614616df43',
	},
	{
		id: 'am_puck',
		name: 'Puck',
		language: 'en-us',
		sha256: 'fcf73c989033e9233e0b98713eca600c8c74dcc1614b37009d5450ff4a2274a0',
	},
	{
		id: 'bf_emma',
		name: 'Emma',
		language: 'en-gb',
		sha256: '669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73',
	},
	{
		id: 'bf_isabella',
		name: 'Isabella',
		language: 'en-gb',
		sha256: '3754352c4aaa46d17f27654ab7518d65b62ad6163a0f55a5f4330c2da2c4e94f',
	},
	{
		id: 'bm_george',
		name: 'George',
		language: 'en-gb',
		sha256: 'c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc',
	},
	{
		id: 'bm_fable',
		name: 'Fable',
		language: 'en-gb',
		sha256: 'f889083196807b4adb15e9204252165f503b8d33d3982e681c52443c49d798f1',
	},
]);

export const DEFAULT_NATURAL_TTS_VOICE_ID = 'af_heart';

const VOICE_SIZE = NATURAL_TTS_STYLE_ROWS * NATURAL_TTS_STYLE_DIM * Float32Array.BYTES_PER_ELEMENT;

export function findNaturalTtsVoice(voiceId: string): NaturalTtsVoice | null {
	return NATURAL_TTS_VOICES.find((voice) => voice.id === voiceId) ?? null;
}

export function getNaturalTtsVoiceAsset(voice: NaturalTtsVoice): NaturalTtsAsset {
	return {url: `${KOKORO_BASE_URL}/voices/${voice.id}.bin`, size: VOICE_SIZE, sha256: voice.sha256};
}

export const NATURAL_TTS_CHANNELS = Object.freeze({
	prepare: 'natural-tts:prepare',
	synthesize: 'natural-tts:synthesize',
	status: 'natural-tts:status',
	statusChanged: 'natural-tts:status-changed',
} as const);

export type NaturalTtsNativeStatus =
	| {readonly state: 'idle'}
	| {readonly state: 'loading'; readonly loadedBytes: number; readonly totalBytes: number}
	| {readonly state: 'ready'}
	| {readonly state: 'failed'; readonly message: string};

export interface NaturalTtsSynthesizeRequest {
	// Phoneme ids including the padding token at both ends.
	readonly tokens: ReadonlyArray<number>;
	readonly voiceId: string;
	readonly speed: number;
}
