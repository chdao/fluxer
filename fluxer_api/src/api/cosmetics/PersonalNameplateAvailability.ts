// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The personal name banners capability (spec 5.7, plan Decision 8) and the limit `max_personal_nameplates`, a
 * count: a user may upload that many banners of their own, and 0 turns uploading and display off for them.
 */

import {memberCosmeticsAvailable} from '@app/api/cosmetics/MemberCosmeticsView';
import {currentLimitSnapshot, featureAvailableToSomeone} from '@app/api/limits/FeatureAvailability';
import {resolveLimitSafe} from '@app/api/limits/LimitConfigUtils';
import {createLimitMatchContext} from '@app/api/limits/LimitMatchContextBuilder';
import type {User} from '@app/api/models/User';
import {PERSONAL_NAMEPLATES_CEILING} from '@fluxer/constants/src/CosmeticsConstants';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import {DEFAULT_RESTRICTED_LIMITS} from '@fluxer/limits/src/LimitDefaults';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';

const LIMIT_KEY = 'max_personal_nameplates' satisfies LimitKey;

/**
 * Whether personal banners can work for at least someone under this configuration: discovery's
 * `features.personal_nameplates` and READY's `gateway_features` (through `disabled_gateway_features`). Needs member
 * cosmetics on for someone and `max_personal_nameplates` at 1 or more for someone; a rule with filters only ever
 * raises a value, so "off for everyone" is 0 in every rule that mentions the key.
 */
export function personalNameplatesAvailable(snapshot: LimitConfigSnapshot | null = currentLimitSnapshot()): boolean {
	return memberCosmeticsAvailable(snapshot) && featureAvailableToSomeone(LIMIT_KEY, snapshot);
}

/** The user's `max_personal_nameplates`, clamped to `0..PERSONAL_NAMEPLATES_CEILING`: their slots are below it. */
export function personalNameplateLimit(
	user: User | null,
	snapshot: LimitConfigSnapshot | null = currentLimitSnapshot(),
): number {
	const value = resolveLimitSafe(
		snapshot,
		createLimitMatchContext({user}),
		LIMIT_KEY,
		DEFAULT_RESTRICTED_LIMITS[LIMIT_KEY],
	);
	return Math.min(PERSONAL_NAMEPLATES_CEILING, Math.max(0, Math.floor(value)));
}

/**
 * Whether any user can resolve `max_personal_nameplates` below `n` under this configuration. When none can (slot 0
 * with the defaults), resolve needs no owner read to know a slot below `n` is within the owner's limit.
 */
export function personalLimitMayBeBelow(
	n: number,
	snapshot: LimitConfigSnapshot | null = currentLimitSnapshot(),
): boolean {
	if (DEFAULT_RESTRICTED_LIMITS[LIMIT_KEY] < n) return true;
	if (!snapshot) return false;
	return snapshot.rules.some((rule) => {
		const value = rule.limits[LIMIT_KEY];
		return value !== undefined && !(value >= n);
	});
}
