// SPDX-License-Identifier: AGPL-3.0-or-later

// Self-hosted shell update feed (FLUXER_UPDATE_BASE_URL, fork builds only).
//
// The feed is one flat directory, e.g. the assets of a Forgejo release with a
// fixed tag (https://git.example/owner/repo/releases/download/desktop-latest):
//
//   releases.win.json, <packId>-<version>-full.nupkg   Velopack feed (Windows)
//   latest-<platform>-<arch>.json                       shell manifest per platform
//
// A shell manifest has upstream's `/latest` shape: {"version": "...",
// "pub_date": "...", "files": {"appimage": {"url": "...", "sha256": "..."}}}.
// File urls may be absolute or relative to the manifest, and must stay on the
// feed's origin.

export function normalizeUpdateFeedUrl(raw: string | null | undefined): string | null {
	const trimmed = raw?.trim() ?? '';
	if (trimmed === '') {
		return null;
	}
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		return null;
	}
	if (url.search !== '' || url.hash !== '') {
		return null;
	}
	return trimmed.replace(/\/+$/u, '');
}

export function updateFeedManifestName(platform: string, arch: string): string {
	return `latest-${platform}-${arch}.json`;
}

export function updateFeedManifestUrl(feedUrl: string, platform: string, arch: string): string {
	return `${feedUrl}/${updateFeedManifestName(platform, arch)}`;
}

export function resolveUpdateFeedFileUrl(feedUrl: string, manifestUrl: string, reference: string): string {
	const resolved = new URL(reference, manifestUrl);
	const feedOrigin = new URL(feedUrl).origin;
	if (resolved.origin !== feedOrigin) {
		throw new Error(`The update feed points at ${resolved.origin}, outside its own origin ${feedOrigin}`);
	}
	return resolved.href;
}

// https://host/owner/repo/releases/download/<tag> -> https://host/owner/repo/releases
export function updateFeedReleasesPage(feedUrl: string): string | null {
	const match = /^(https?:\/\/[^?#]+\/releases)\/download\/[^/?#]+$/u.exec(feedUrl);
	return match ? match[1] : null;
}

export interface UpdateFeedManifestFile {
	readonly url: string | null;
	readonly sha256: string | null;
}

export interface UpdateFeedManifest {
	readonly version: string;
	readonly pubDate: string | null;
	readonly files: Readonly<Record<string, UpdateFeedManifestFile>>;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function parseUpdateFeedManifest(payload: unknown): UpdateFeedManifest {
	if (!isObject(payload)) {
		throw new Error('Latest version response is not an object');
	}
	const version = nonEmptyString(payload.version);
	if (version == null) {
		throw new Error('Latest version response missing version string');
	}
	const files: Record<string, UpdateFeedManifestFile> = {};
	if (isObject(payload.files)) {
		for (const [format, entry] of Object.entries(payload.files)) {
			if (!isObject(entry)) continue;
			const sha256 = nonEmptyString(entry.sha256);
			files[format] = {url: nonEmptyString(entry.url), sha256: sha256?.toLowerCase() ?? null};
		}
	}
	return {version, pubDate: nonEmptyString(payload.pub_date), files};
}
