// SPDX-License-Identifier: AGPL-3.0-or-later

import type {NaturalTtsLanguage} from '@fluxer/desktop_ipc/src/NaturalTtsContract';

export interface KokoroSynthesizeRequest {
	readonly type: 'synthesize';
	readonly requestId: number;
	readonly text: string;
	readonly voiceId: string;
	readonly language: NaturalTtsLanguage;
	readonly speed: number;
}

export interface KokoroPrepareRequest {
	readonly type: 'prepare';
	readonly voiceId: string;
}

export interface KokoroCancelRequest {
	readonly type: 'cancel';
	// Requests with an id at or below this are dropped.
	readonly upToRequestId: number;
}

export type KokoroWorkerRequest = KokoroSynthesizeRequest | KokoroPrepareRequest | KokoroCancelRequest;

export interface KokoroProgressMessage {
	readonly type: 'progress';
	readonly loadedBytes: number;
	readonly totalBytes: number;
}

export interface KokoroReadyMessage {
	readonly type: 'ready';
}

export interface KokoroAudioMessage {
	readonly type: 'audio';
	readonly requestId: number;
	readonly samples: Float32Array<ArrayBuffer>;
	readonly sampleRate: number;
}

export interface KokoroErrorMessage {
	readonly type: 'error';
	// Null when loading the model failed rather than one request.
	readonly requestId: number | null;
	readonly message: string;
}

export type KokoroWorkerMessage = KokoroProgressMessage | KokoroReadyMessage | KokoroAudioMessage | KokoroErrorMessage;
