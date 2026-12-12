// SPDX-License-Identifier: AGPL-3.0-or-later

export const MEDIA_PROXY_METADATA_REQUEST_VERSION = 2 as const;

export type MediaProxyNsfwMode = 'block' | 'flag' | 'allow';

export function mediaProxyMetadataPolicy(nsfw: MediaProxyNsfwMode): MediaProxyMetadataPolicy {
	return {
		version: MEDIA_PROXY_METADATA_REQUEST_VERSION,
		nsfw,
	};
}

interface MediaProxyMetadataPolicy {
	version?: typeof MEDIA_PROXY_METADATA_REQUEST_VERSION;
	nsfw: MediaProxyNsfwMode;
}

type MediaProxyMetadataExternalRequest = {
	type: 'external';
	url: string;
	with_base64?: boolean;
	/**
	 * `false` makes the proxy fail the request on the origin's first 3xx instead of following it (up to 5 hops,
	 * each checked against its public network policy). Absent means follow.
	 */
	follow_redirects?: boolean;
} & MediaProxyMetadataPolicy;
export type MediaProxyMetadataUploadRequest = {
	type: 'upload';
	upload_filename: string;
	filename?: string;
} & MediaProxyMetadataPolicy;
type MediaProxyMetadataBase64Request = {
	type: 'base64';
	base64: string;
} & MediaProxyMetadataPolicy;
type MediaProxyMetadataS3Request = {
	type: 's3';
	bucket: string;
	key: string;
	with_base64?: boolean;
} & MediaProxyMetadataPolicy;
export type MediaProxyMetadataRequest =
	| MediaProxyMetadataExternalRequest
	| MediaProxyMetadataUploadRequest
	| MediaProxyMetadataBase64Request
	| MediaProxyMetadataS3Request;

export interface MediaProxyMetadataOptions {
	sizeBytes?: number;
	/** How long to wait for the proxy's answer, in ms; replaces the size-based default when set. */
	timeoutMs?: number;
}

export interface MediaProxyMetadataResponse {
	format: string;
	content_type: string;
	content_hash: string;
	size: number;
	width?: number | null;
	height?: number | null;
	duration?: number;
	placeholder?: string;
	base64?: string;
	animated?: boolean;
	nsfw: boolean;
	nsfw_probability?: number;
}

export interface MediaProxySniffResponse {
	content_type: string | null;
}

export interface MediaProxyStorageObject {
	bucket: string;
	key: string;
}

export interface MediaProxyStrippedObject {
	contentType: string;
	width?: number;
	height?: number;
}

export interface MediaProxyIngestedObject {
	metadata: MediaProxyMetadataResponse;
	stripped: MediaProxyStrippedObject | null;
}

/** Audio re-encoded by the media proxy as Ogg Opus (48 kHz, mono or stereo as the source). */
export interface MediaProxyTranscodedAudio {
	bytes: Uint8Array;
	channels: number;
	durationSeconds: number | null;
}

export abstract class IMediaService {
	abstract getMetadata(
		request: MediaProxyMetadataRequest,
		options?: MediaProxyMetadataOptions,
	): Promise<MediaProxyMetadataResponse | null>;

	abstract getExternalMediaProxyURL(url: string): string;

	abstract sniffUpload(uploadFilename: string): Promise<MediaProxySniffResponse | null>;

	abstract stripObjectMetadata(
		source: MediaProxyStorageObject,
		contentType: string,
		outputPath: string,
	): Promise<MediaProxyStrippedObject | null>;

	abstract ingestUpload(
		request: MediaProxyMetadataUploadRequest,
		outputPath: string,
		options?: MediaProxyMetadataOptions,
	): Promise<MediaProxyIngestedObject | null>;

	abstract stripImageMetadata(image: Uint8Array): Promise<Uint8Array | null>;

	abstract getAudioDurationSeconds(base64: string): Promise<number | null>;

	/** Re-encode base64 audio as Ogg Opus; null when the media proxy cannot (or does not yet) do it. */
	abstract transcodeAudioToOpus(base64: string): Promise<MediaProxyTranscodedAudio | null>;
}
