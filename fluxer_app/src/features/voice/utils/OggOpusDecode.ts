// SPDX-License-Identifier: AGPL-3.0-or-later

// Soundboard and entrance sounds are stored as Ogg Opus. Chromium and Firefox decode that natively
// with decodeAudioData; WebKit's support is uncertain, so when the native decode rejects an Ogg file
// it is decoded here with libopus compiled to wasm (`opus-decoder`), loaded only on that path.

const OGG_CAPTURE_PATTERN = [0x4f, 0x67, 0x67, 0x53]; // "OggS"
const OGG_PAGE_HEADER_BYTES = 27;
const OGG_FLAG_CONTINUED = 0x01;
const OGG_FLAG_BEGINNING = 0x02;
const OPUS_SAMPLE_RATE = 48_000;
const OPUS_HEAD = 'OpusHead';

export interface OpusHead {
	channels: number;
	preSkip: number;
	/** 0: mono/stereo, one stream. 1+: a channel mapping table follows. */
	mappingFamily: number;
	streamCount: number;
	coupledStreamCount: number;
	channelMappingTable: Array<number>;
}

export interface OggOpusStream {
	head: OpusHead;
	/** The audio packets, in order (OpusHead and OpusTags excluded). */
	packets: Array<Uint8Array>;
	/** Granule position (48 kHz samples, pre-skip included) of the last page, or null if unknown. */
	finalGranule: number | null;
}

export function startsWithOggCapturePattern(bytes: Uint8Array): boolean {
	return bytes.length >= 4 && OGG_CAPTURE_PATTERN.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
	return String.fromCharCode(...bytes.subarray(start, start + length));
}

function parseOpusHead(packet: Uint8Array): OpusHead {
	if (packet.length < 19 || ascii(packet, 0, 8) !== OPUS_HEAD) {
		throw new Error('Ogg stream is not Opus');
	}
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	const channels = packet[9]!;
	const preSkip = view.getUint16(10, true);
	const mappingFamily = packet[18]!;
	if (channels === 0) throw new Error('OpusHead has no channels');
	if (mappingFamily === 0) {
		if (channels > 2) throw new Error('OpusHead mapping family 0 with more than two channels');
		return {
			channels,
			preSkip,
			mappingFamily,
			streamCount: 1,
			coupledStreamCount: channels - 1,
			channelMappingTable: channels === 1 ? [0] : [0, 1],
		};
	}
	if (packet.length < 21 + channels) throw new Error('OpusHead channel mapping table is truncated');
	return {
		channels,
		preSkip,
		mappingFamily,
		streamCount: packet[19]!,
		coupledStreamCount: packet[20]!,
		channelMappingTable: Array.from(packet.subarray(21, 21 + channels)),
	};
}

/** Split an Ogg Opus file into its identification header and audio packets (first logical stream). */
export function demuxOggOpus(bytes: Uint8Array): OggOpusStream {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const packets: Array<Uint8Array> = [];
	let serial: number | null = null;
	let pending: Array<Uint8Array> = [];
	let finalGranule: number | null = null;
	let offset = 0;
	while (offset + OGG_PAGE_HEADER_BYTES <= bytes.length) {
		if (!startsWithOggCapturePattern(bytes.subarray(offset))) throw new Error('Ogg page sync lost');
		const flags = bytes[offset + 5]!;
		const granuleLow = view.getUint32(offset + 6, true);
		const granuleHigh = view.getInt32(offset + 10, true);
		const pageSerial = view.getUint32(offset + 14, true);
		const segmentCount = bytes[offset + 26]!;
		const tableStart = offset + OGG_PAGE_HEADER_BYTES;
		let dataStart = tableStart + segmentCount;
		if (dataStart > bytes.length) throw new Error('Ogg page header is truncated');
		if (serial === null && flags & OGG_FLAG_BEGINNING) serial = pageSerial;
		const ours = pageSerial === serial;
		if (ours && !(flags & OGG_FLAG_CONTINUED)) pending = [];
		for (let index = 0; index < segmentCount; index++) {
			const lacing = bytes[tableStart + index]!;
			if (dataStart + lacing > bytes.length) throw new Error('Ogg page body is truncated');
			if (ours) pending.push(bytes.subarray(dataStart, dataStart + lacing));
			dataStart += lacing;
			if (ours && lacing < 255) {
				const length = pending.reduce((total, part) => total + part.length, 0);
				const packet = new Uint8Array(length);
				let at = 0;
				for (const part of pending) {
					packet.set(part, at);
					at += part.length;
				}
				packets.push(packet);
				pending = [];
			}
		}
		// -1 means "no packet ends on this page".
		if (ours && !(granuleLow === 0xffffffff && granuleHigh === -1)) {
			finalGranule = granuleHigh * 2 ** 32 + granuleLow;
		}
		offset = dataStart;
	}
	if (packets.length < 2) throw new Error('Ogg Opus stream has no headers');
	const head = parseOpusHead(packets[0]!);
	// packets[1] is OpusTags.
	return {head, packets: packets.slice(2), finalGranule};
}

export interface DecodedPcm {
	channelData: Array<Float32Array>;
	sampleRate: number;
}

/** Decode an Ogg Opus file to 48 kHz float PCM, trimmed of pre-skip and end padding. */
export async function decodeOggOpusToPcm(bytes: Uint8Array): Promise<DecodedPcm> {
	const stream = demuxOggOpus(bytes);
	const {OpusDecoder} = await import(/* webpackChunkName: "opus-decoder" */ 'opus-decoder');
	const {head} = stream;
	const decoder = new OpusDecoder({
		channels: head.channels,
		streamCount: head.streamCount,
		coupledStreamCount: head.coupledStreamCount,
		channelMappingTable: head.channelMappingTable,
		preSkip: head.preSkip,
	});
	try {
		await decoder.ready;
		const decoded = decoder.decodeFrames(stream.packets);
		// The last page's granule position counts pre-skip; anything past it is encoder padding.
		const expected =
			stream.finalGranule !== null ? Math.max(0, stream.finalGranule - head.preSkip) : decoded.samplesDecoded;
		const length = Math.min(decoded.samplesDecoded, expected);
		return {
			channelData: decoded.channelData.slice(0, head.channels).map((channel) => channel.slice(0, length)),
			sampleRate: decoded.sampleRate ?? OPUS_SAMPLE_RATE,
		};
	} finally {
		decoder.free();
	}
}

type AudioBufferFactory = Pick<BaseAudioContext, 'createBuffer'>;

export async function decodeOggOpusToAudioBuffer(ctx: AudioBufferFactory, bytes: Uint8Array): Promise<AudioBuffer> {
	const pcm = await decodeOggOpusToPcm(bytes);
	const frames = pcm.channelData[0]?.length ?? 0;
	if (frames === 0) throw new Error('Ogg Opus stream decoded to no audio');
	const buffer = ctx.createBuffer(pcm.channelData.length, frames, pcm.sampleRate);
	pcm.channelData.forEach((channel, index) => buffer.copyToChannel(channel as Float32Array<ArrayBuffer>, index));
	return buffer;
}

/**
 * decodeAudioData, falling back to the wasm Opus decoder when the browser rejects an Ogg file.
 * `onFallback` is told when the fallback is used (for logging).
 */
export async function decodeAudioDataWithOpusFallback(
	ctx: Pick<BaseAudioContext, 'createBuffer' | 'decodeAudioData'>,
	bytes: ArrayBuffer,
	onFallback?: (nativeError: unknown) => void,
): Promise<AudioBuffer> {
	const isOgg = startsWithOggCapturePattern(new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength)));
	// decodeAudioData detaches the buffer it is given, so keep our own copy for the fallback.
	const fallbackBytes = isOgg ? new Uint8Array(bytes.slice(0)) : null;
	try {
		return await ctx.decodeAudioData(bytes);
	} catch (nativeError) {
		if (!fallbackBytes) throw nativeError;
		onFallback?.(nativeError);
		return decodeOggOpusToAudioBuffer(ctx, fallbackBytes);
	}
}
