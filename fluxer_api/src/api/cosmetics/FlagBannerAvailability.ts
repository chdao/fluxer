// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The flag banners capability (charles/fluxer-native#1528) and the limit `feature_flag_banners`, a toggle: 1 lets a
 * user put on a flag banner and shows the one they wear, 0 refuses `flag` in their saves (`MISSING_PERMISSIONS`) and
 * leaves it out of their member payloads. Default on for everyone; it needs member cosmetics on as well.
 */

import {memberCosmeticsAvailable} from '@app/api/cosmetics/MemberCosmeticsView';
import {currentLimitSnapshot, featureAvailableToSomeone, userHasFeature} from '@app/api/limits/FeatureAvailability';
import type {User} from '@app/api/models/User';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';

export const FLAG_BANNERS_FEATURE_KEY = 'feature_flag_banners' satisfies LimitKey;

/**
 * Whether flag banners can work for at least someone under this configuration: discovery's `features.flag_banners`
 * and READY's `gateway_features` (through `disabled_gateway_features`). False when `feature_member_cosmetics` or
 * `feature_flag_banners` is 0 in every rule that mentions it.
 */
export function flagBannersAvailable(snapshot: LimitConfigSnapshot | null = currentLimitSnapshot()): boolean {
	return memberCosmeticsAvailable(snapshot) && featureAvailableToSomeone(FLAG_BANNERS_FEATURE_KEY, snapshot);
}

/** The user's `feature_flag_banners`: 1 lets them wear a flag banner and shows it, 0 refuses and hides it. */
export function userMayWearFlagBanner(user: User | null): boolean {
	return userHasFeature(FLAG_BANNERS_FEATURE_KEY, user);
}
