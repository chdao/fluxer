// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The community tags capability (charles/fluxer-native#1530) and the limit `feature_guild_tags`, a toggle: 1 lets a
 * user put on a community tag, 0 refuses it (`MISSING_PERMISSIONS`). Default on. When it is 0 for everyone, the
 * instance does not advertise the capability and user objects carry no `tag`.
 */

import {currentLimitSnapshot, featureAvailableToSomeone, userHasFeature} from '@app/api/limits/FeatureAvailability';
import type {User} from '@app/api/models/User';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';

export const GUILD_TAGS_FEATURE_KEY = 'feature_guild_tags' satisfies LimitKey;

/**
 * Whether community tags can work for at least someone under this configuration: discovery's `features.guild_tags`,
 * READY's `gateway_features` (through `disabled_gateway_features`), and whether user objects carry `tag` at all.
 */
export function guildTagsAvailable(snapshot: LimitConfigSnapshot | null = currentLimitSnapshot()): boolean {
	return featureAvailableToSomeone(GUILD_TAGS_FEATURE_KEY, snapshot);
}

/** Whether the user may put on a community tag: `feature_guild_tags` at 1 and no `no_guild_tag` trait. */
export function userMayWearGuildTag(user: User): boolean {
	if (user.traits.has(UserTraits.NO_GUILD_TAG)) return false;
	return userHasFeature(GUILD_TAGS_FEATURE_KEY, user);
}
