// SPDX-License-Identifier: AGPL-3.0-or-later

export const IS_OFFLINE_BUILD = process.env.FLUXER_OFFLINE === '1';

export const ARE_UPDATES_DISABLED_BY_BUILD = process.env.FLUXER_DISABLE_UPDATES === '1';
