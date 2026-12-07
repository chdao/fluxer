// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unread counts (fork): how many messages of a community channel are newer than the user's read marker, counted on
 * demand, sent on READY's read states to sessions that identify with `GatewayIdentifyFlags.UNREAD_COUNTS` and
 * answered by `POST /read-states/unread-counts`. Advertised as `features.unread_counts` and READY's
 * `gateway_features` entry `unread_counts`.
 */

/** The largest count: 100 means "100 or more". */
export const UNREAD_COUNT_CAP = 100;
/** Channels per request, and per READY. */
export const UNREAD_COUNT_MAX_CHANNELS = 100;
/** Message buckets looked at per channel (about 21 months); past them the count answers the cap. */
export const UNREAD_COUNT_MAX_BUCKETS = 64;
/** Channels counted at once. */
export const UNREAD_COUNT_CONCURRENCY = 8;
/** The most READY waits for counts. */
export const UNREAD_COUNT_READY_BUDGET_MS = 1500;
/** The most one "viewable channels" call to the gateway may take. */
export const UNREAD_COUNT_VIEWABLE_TIMEOUT_MS = 1000;
/**
 * The most `POST /read-states/unread-counts` spends authorising and counting: the channels not counted by then are
 * left out of the answer, and no gateway call or count starts after it. Of the order of the READY budget.
 */
export const UNREAD_COUNT_REQUEST_BUDGET_MS = 2000;
