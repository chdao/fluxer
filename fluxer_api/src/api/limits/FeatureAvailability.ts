// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The two questions a feature toggle limit (a `feature_*` key, 1 on and 0 off) answers: can the feature work for
 * anyone under this configuration (so the instance advertises it), and does it for this user. Member cosmetics
 * and game icons ask them for their own keys.
 */

import {getGlobalLimitConfigSnapshot} from '@app/api/limits/LimitConfigService';
import {resolveLimitSafe} from '@app/api/limits/LimitConfigUtils';
import {createLimitMatchContext} from '@app/api/limits/LimitMatchContextBuilder';
import type {User} from '@app/api/models/User';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import {DEFAULT_RESTRICTED_LIMITS} from '@fluxer/limits/src/LimitDefaults';
import type {LimitConfigSnapshot, LimitMatchContext} from '@fluxer/limits/src/LimitTypes';

/** This process's limit configuration, or null before the limit service is up (the defaults then apply). */
export function currentLimitSnapshot(): LimitConfigSnapshot | null {
	try {
		return getGlobalLimitConfigSnapshot();
	} catch {
		return null;
	}
}

/**
 * Whether any user can resolve `key` below 1 under this configuration. When none can (the default), a caller
 * needs no user read to know the feature is on.
 */
export function featureMayBeOff(key: LimitKey, snapshot: LimitConfigSnapshot | null): boolean {
	if (DEFAULT_RESTRICTED_LIMITS[key] < 1) return true;
	if (!snapshot) return false;
	return snapshot.rules.some((rule) => {
		const value = rule.limits[key];
		return value !== undefined && !(value >= 1);
	});
}

/**
 * Whether the feature can work for at least someone under this configuration, so the instance advertises it.
 * False only when the limits turn `key` off for everyone. Each rule's own filters, none and all of them together
 * are the contexts tried: a user matching any one rule's filters, or none, or every filter.
 */
export function featureAvailableToSomeone(
	key: LimitKey,
	snapshot: LimitConfigSnapshot | null = currentLimitSnapshot(),
): boolean {
	if (!featureMayBeOff(key, snapshot)) return true;
	if (!snapshot) return DEFAULT_RESTRICTED_LIMITS[key] >= 1;
	const contexts: Array<LimitMatchContext> = [{traits: new Set(), guildFeatures: new Set()}];
	const allTraits = new Set<string>();
	const allGuildFeatures = new Set<string>();
	for (const rule of snapshot.rules) {
		const traits = new Set(rule.filters?.traits ?? []);
		const guildFeatures = new Set(rule.filters?.guildFeatures ?? []);
		for (const trait of traits) allTraits.add(trait);
		for (const feature of guildFeatures) allGuildFeatures.add(feature);
		contexts.push({traits, guildFeatures});
	}
	contexts.push({traits: allTraits, guildFeatures: allGuildFeatures});
	return contexts.some((ctx) => resolveLimitSafe(snapshot, ctx, key, 1) >= 1);
}

/** The user's value of `key`: 1 turns the feature on for them, 0 off. */
export function userHasFeature(key: LimitKey, user: User | null): boolean {
	const snapshot = currentLimitSnapshot();
	if (!featureMayBeOff(key, snapshot)) return true;
	return resolveLimitSafe(snapshot, createLimitMatchContext({user}), key, 1) >= 1;
}
