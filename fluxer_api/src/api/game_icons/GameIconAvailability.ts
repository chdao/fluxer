// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The game icons switch (spec 6.5), the limit `feature_game_icons`. Plan Decision 7 folds the upstream switch into
 * it: off for everyone, the instance advertises no capability and makes no Steam request at all.
 */

import {currentLimitSnapshot, featureAvailableToSomeone, userHasFeature} from '@app/api/limits/FeatureAvailability';
import type {User} from '@app/api/models/User';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';

const FEATURE_KEY = 'feature_game_icons' satisfies LimitKey;

/**
 * Whether game icons can work for at least someone under this configuration: discovery's `features.game_icons`,
 * READY's `gateway_features` (through `disabled_gateway_features`) and whether Steam may be asked at all.
 */
export function gameIconsAvailable(snapshot: LimitConfigSnapshot | null = currentLimitSnapshot()): boolean {
	return featureAvailableToSomeone(FEATURE_KEY, snapshot);
}

/** The user's `feature_game_icons`: 0 strips their `steam_app_id` at validation, so their activity has no icon. */
export function userMayUseGameIcons(user: User | null): boolean {
	return userHasFeature(FEATURE_KEY, user);
}
