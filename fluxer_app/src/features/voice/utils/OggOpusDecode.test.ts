// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {
	decodeAudioDataWithOpusFallback,
	demuxOggOpus,
	startsWithOggCapturePattern,
} from '@app/features/voice/utils/OggOpusDecode';
import {describe, expect, test, vi} from 'vitest';

// 0.5 s of 440 Hz left / 660 Hz right (amplitude 1/8), 48 kHz stereo, libopus 32 kb/s, bit-exact Ogg (ffmpeg).
const FIXTURE = new Uint8Array(readFileSync(new URL('./__fixtures__/stereo-500ms.opus.ogg', import.meta.url)));

/** The parts of an AudioBuffer the fallback uses, without a browser. */
class FakeAudioBuffer {
	readonly channels: Array<Float32Array>;
	constructor(
		readonly numberOfChannels: number,
		readonly length: number,
		readonly sampleRate: number,
	) {
		this.channels = Array.from({length: numberOfChannels}, () => new Float32Array(length));
	}
	get duration(): number {
		return this.length / this.sampleRate;
	}
	copyToChannel(source: Float32Array, channel: number): void {
		this.channels[channel]!.set(source);
	}
}

function webKitLikeContext() {
	return {
		decodeAudioData: vi.fn(async (bytes: ArrayBuffer) => {
			// Mirror the real API: the buffer handed over is detached, then the decode is refused.
			structuredClone(bytes, {transfer: [bytes]});
			throw new DOMException('Decoding failed', 'EncodingError');
		}),
		createBuffer: vi.fn(
			(channels: number, length: number, sampleRate: number) =>
				new FakeAudioBuffer(channels, length, sampleRate) as unknown as AudioBuffer,
		),
	};
}

function rms(samples: Float32Array): number {
	return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
}

describe('Ogg Opus fallback decode', () => {
	test('demuxes the fixture', () => {
		expect(startsWithOggCapturePattern(FIXTURE)).toBe(true);
		const stream = demuxOggOpus(FIXTURE);
		expect(stream.head).toMatchObject({channels: 2, mappingFamily: 0, streamCount: 1, coupledStreamCount: 1});
		expect(stream.packets.length).toBeGreaterThan(20);
		expect(stream.finalGranule! - stream.head.preSkip).toBe(24_000);
	});

	test('decodes with the wasm decoder when decodeAudioData rejects an Ogg file', async () => {
		const ctx = webKitLikeContext();
		const onFallback = vi.fn();
		const buffer = (await decodeAudioDataWithOpusFallback(
			ctx,
			FIXTURE.slice().buffer,
			onFallback,
		)) as unknown as FakeAudioBuffer;

		expect(ctx.decodeAudioData).toHaveBeenCalledOnce();
		expect(onFallback).toHaveBeenCalledWith(expect.any(DOMException));
		expect(buffer.numberOfChannels).toBe(2);
		expect(buffer.sampleRate).toBe(48_000);
		expect(buffer.duration).toBeCloseTo(0.5, 3);
		// Real audio came out on both channels, not silence.
		expect(rms(buffer.channels[0]!)).toBeGreaterThan(0.05);
		expect(rms(buffer.channels[1]!)).toBeGreaterThan(0.05);
	});

	test('uses the native decode when it works and never loads the fallback', async () => {
		const native = {duration: 0.5} as AudioBuffer;
		const ctx = {decodeAudioData: vi.fn(async () => native), createBuffer: vi.fn()};
		await expect(decodeAudioDataWithOpusFallback(ctx, FIXTURE.slice().buffer)).resolves.toBe(native);
		expect(ctx.createBuffer).not.toHaveBeenCalled();
	});

	test('rethrows the native error for anything that is not Ogg', async () => {
		const ctx = webKitLikeContext();
		const wav = new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt ').buffer;
		await expect(decodeAudioDataWithOpusFallback(ctx, wav)).rejects.toBeInstanceOf(DOMException);
		expect(ctx.createBuffer).not.toHaveBeenCalled();
	});

	test('rejects an Ogg stream that is not Opus', () => {
		const vorbis = FIXTURE.slice();
		const head = vorbis.findIndex(
			(_, index) => String.fromCharCode(...vorbis.subarray(index, index + 8)) === 'OpusHead',
		);
		vorbis.set(new TextEncoder().encode('XpusHead'), head);
		expect(() => demuxOggOpus(vorbis)).toThrow('Ogg stream is not Opus');
	});
});
