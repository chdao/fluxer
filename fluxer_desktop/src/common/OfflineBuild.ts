// SPDX-License-Identifier: AGPL-3.0-or-later

export const IS_OFFLINE_BUILD = process.env.FLUXER_OFFLINE === '1';

export const ARE_UPDATES_DISABLED_BY_BUILD = process.env.FLUXER_DISABLE_UPDATES === '1';

// Self-hosted shell update feed baked in by scripts/build.mjs (empty = upstream
// feeds, or none when updates are disabled). See common/UpdateFeed.ts.
export const BUILD_UPDATE_FEED_URL = process.env.FLUXER_UPDATE_BASE_URL ?? '';
