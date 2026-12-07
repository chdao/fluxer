// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The unread counts switch, the limit `feature_unread_counts` (default 1). At 0 for a user, that user's READY carries
 * no counts and `POST /read-states/unread-counts` answers as an unknown route does; at 0 for everyone, the instance
 * does not advertise the capability either. Nothing is stored by the feature, so turning it off and on loses nothing.
 */

import {currentLimitSnapshot, featureAvailableToSomeone, userHasFeature} from '@app/api/limits/FeatureAvailability';
import type {User} from '@app/api/models/User';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';

export const UNREAD_COUNTS_FEATURE_KEY = 'feature_unread_counts' satisfies LimitKey;

/** Whether unread counts can work for at least someone: discovery's `features.unread_counts`. */
export function unreadCountsAvailable(snapshot: LimitConfigSnapshot | null = currentLimitSnapshot()): boolean {
	return featureAvailableToSomeone(UNREAD_COUNTS_FEATURE_KEY, snapshot);
}

/** The user's `feature_unread_counts`: 0 means no counts in their READY, no route, no `unread_counts` in READY. */
export function userMayGetUnreadCounts(user: User | null): boolean {
	return userHasFeature(UNREAD_COUNTS_FEATURE_KEY, user);
}
