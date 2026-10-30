// SPDX-License-Identifier: AGPL-3.0-or-later

import {BUILD_CHANNEL} from '@electron/common/BuildChannel';
import {DOWNLOAD_PAGE_URLS} from '@electron/common/Constants';
import {updateFeedReleasesPage} from '@electron/common/UpdateFeed';
import {type ManualDesktopFormat, SELF_HOSTED_UPDATE_FEED_URL} from '@electron/main/ShellDownloadFormats';

export const DOWNLOAD_PAGE_URL =
	(SELF_HOSTED_UPDATE_FEED_URL == null ? null : updateFeedReleasesPage(SELF_HOSTED_UPDATE_FEED_URL)) ??
	DOWNLOAD_PAGE_URLS[BUILD_CHANNEL];

export type ManualLatestFile = {url: string; sha256: string | null};

export type ManualLatestInfo = {
	version: string;
	pubDate: string | null;
	files: Partial<Record<ManualDesktopFormat, ManualLatestFile>>;
};

function getManualDownloadFormatPreference(): Array<ManualDesktopFormat> {
	if (process.platform === 'darwin') {
		return ['dmg', 'zip'];
	}
	if (process.platform === 'win32') {
		return ['setup'];
	}
	return [];
}

export function getManualDownloadUrl(info: ManualLatestInfo): string {
	for (const format of getManualDownloadFormatPreference()) {
		const url = info.files[format]?.url;
		if (url) {
			return url;
		}
	}
	return DOWNLOAD_PAGE_URL;
}
