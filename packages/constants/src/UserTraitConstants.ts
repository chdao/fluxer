// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ValueOf} from '@fluxer/constants/src/ValueOf';

export const UserTraits = {
	SSO: 'sso',
	PASSKEY: 'passkey',
	DOB_DEFERRED: 'dob_deferred',
	DOB_SKIPPED: 'dob_skipped',
	BELOW_MINIMUM_AGE: 'below_minimum_age',
	/** Assigned by an admin: the user may not upload, replace or wear a personal name banner. */
	NO_PERSONAL_NAMEPLATES: 'no_personal_nameplates',
	/** Assigned by an admin: the user may not put on a flag banner (one already worn stays until an admin clears it). */
	NO_FLAG_BANNERS: 'no_flag_banners',
	/** Assigned by an admin: the user may not put on a community tag (one already worn stays until an admin clears it). */
	NO_GUILD_TAG: 'no_guild_tag',
} as const;

export type UserTrait = ValueOf<typeof UserTraits>;

export type UserTraitSet = ReadonlySet<string> | ReadonlyArray<string>;

export function hasUserTrait(traits: UserTraitSet, trait: UserTrait): boolean {
	return 'has' in traits ? traits.has(trait) : traits.includes(trait);
}
