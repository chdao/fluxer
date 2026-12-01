// SPDX-License-Identifier: AGPL-3.0-or-later

import type {User} from '@app/api/models/User';
import {canReachOthers, isInteractionTierEnforced} from '@app/api/user/AccountTier';
import {isProfileHidden} from '@app/api/user/ProfileVisibility';
import {UserFlags} from '@fluxer/constants/src/UserConstants';

/**
 * Whether others may see the community tag this user wears (community tags, charles/fluxer-native#1530). Not when the
 * profile is hidden or under enforcement (others see a pseudonym), not when it is restricted (others see no avatar
 * and no display name), and not for a deleted account: the same accounts whose public fields
 * `mapUserToPartialResponse` withholds.
 */
export function tagVisibleToOthers(user: User): boolean {
	if ((user.flags & UserFlags.DELETED) !== 0n) return false;
	if (isProfileHidden(user)) return false;
	if (isInteractionTierEnforced() && !canReachOthers(user)) return false;
	return true;
}
