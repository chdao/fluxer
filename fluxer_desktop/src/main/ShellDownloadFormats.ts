// SPDX-License-Identifier: AGPL-3.0-or-later

import {BUILD_CHANNEL, type BuildChannel} from '@electron/common/BuildChannel';
import {BUILD_UPDATE_FEED_URL} from '@electron/common/OfflineBuild';
import {
	normalizeUpdateFeedUrl,
	resolveUpdateFeedFileUrl,
	type UpdateFeedManifest,
	updateFeedManifestUrl,
} from '@electron/common/UpdateFeed';

type DesktopDownloadArch = 'x64' | 'arm64';

function getDesktopDownloadArch(arch: NodeJS.Architecture): DesktopDownloadArch {
	return arch === 'arm64' ? 'arm64' : 'x64';
}

const DESKTOP_DOWNLOAD_ARCH = getDesktopDownloadArch(process.arch);
const PACKAGE_ORIGIN_ENV = 'FLUXER_DESKTOP_PACKAGE_ORIGIN';
const CHANNEL_PACKAGE_ORIGINS: Record<BuildChannel, string> = {
	stable: 'https://pkgs.fluxer.com',
	canary: 'https://pkgs.fluxer.com',
	development: 'http://localhost:48780',
};

export function resolveDesktopPackageOrigin(): string {
	const override = process.env?.[PACKAGE_ORIGIN_ENV];
	if (override == null || override.trim().length === 0) {
		return CHANNEL_PACKAGE_ORIGINS[BUILD_CHANNEL];
	}
	return override.trim().replace(/\/+$/u, '');
}

// Fork builds bake a flat self-hosted feed in (FLUXER_UPDATE_BASE_URL); then the
// shell never asks the official package origin for shell updates.
export const SELF_HOSTED_UPDATE_FEED_URL = normalizeUpdateFeedUrl(BUILD_UPDATE_FEED_URL);

export function getUpdateBaseUrl(platform: NodeJS.Platform = process.platform): string {
	if (SELF_HOSTED_UPDATE_FEED_URL != null) {
		return SELF_HOSTED_UPDATE_FEED_URL;
	}
	return `${resolveDesktopPackageOrigin()}/desktop/${BUILD_CHANNEL}/${platform}/${DESKTOP_DOWNLOAD_ARCH}`;
}

export function getLatestShellManifestUrl(platform: NodeJS.Platform = process.platform): string {
	if (SELF_HOSTED_UPDATE_FEED_URL != null) {
		return updateFeedManifestUrl(SELF_HOSTED_UPDATE_FEED_URL, platform, DESKTOP_DOWNLOAD_ARCH);
	}
	return `${getUpdateBaseUrl(platform)}/latest`;
}

export function getAppImageDownloadUrl(manifest: UpdateFeedManifest): string {
	if (SELF_HOSTED_UPDATE_FEED_URL == null) {
		return `${getUpdateBaseUrl()}/${manifest.version}/appimage`;
	}
	const reference = manifest.files.appimage?.url;
	if (reference == null) {
		throw new Error('The update feed lists no AppImage download');
	}
	return resolveUpdateFeedFileUrl(SELF_HOSTED_UPDATE_FEED_URL, getLatestShellManifestUrl('linux'), reference);
}

export const MANUAL_DESKTOP_FORMATS = ['setup', 'dmg', 'zip', 'appimage', 'deb', 'rpm', 'tar_gz'] as const;

export type ManualDesktopFormat = (typeof MANUAL_DESKTOP_FORMATS)[number];
