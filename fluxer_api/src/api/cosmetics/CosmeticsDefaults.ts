// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The standing "Use in all communities" choice (charles/fluxer-native#1541; design in
 * `.forgejo/DESIGN-cosmetics-default.md`).
 *
 * - Set only by `PUT /users/@me/cosmetics/everywhere`: each field the request sets becomes the default for that field
 *   (a null takes it off everywhere and clears that field's default); an omitted field keeps its default.
 * - Worn when a membership is made (join by any path, creating a community), before `GUILD_MEMBER_ADD` (or the new
 *   community's first state) is sent, so other members' rows show it with no update after. Each field is checked on
 *   its own with the wear check of the new community: a field it refuses (blocked there, the source community left,
 *   the feature off, the personal slot emptied) is left off there, and the others are still worn.
 * - Never overwrites: only fields the new member row does not already set, and only at creation. A later choice in
 *   one community stays; the default is not applied again to existing memberships.
 * - Display switches (hide personal banners, hide flags) stay display-side: the default is written, and the
 *   community's switch decides what is shown, as for any save.
 * - It keeps at most one of a flag and a preset banner (preset banners spec 4.3): a code for one takes the other
 *   off the default, as it does on a member row.
 */

import type {GuildID, UserID} from '@app/api/BrandedTypes';
import type {EverywhereChoice} from '@app/api/cosmetics/CosmeticsEverywhere';
import type {UserCosmeticsDefaultRow} from '@app/api/database/types/CosmeticsTypes';
import {Logger} from '@app/api/Logger';
import type {GuildMember} from '@app/api/models/GuildMember';

/** The per-user lock under which the default row is read and written. */
export const cosmeticsDefaultLockKey = (userId: bigint) => `cosmetics:default:${userId}:lock`;

/**
 * What a "set everywhere" request makes the default: as `EverywhereChoice`, with a chosen banner's source community
 * (`INSTANCE_SCOPE` for an instance banner) so it can be taken off when that source withdraws it.
 */
export interface DefaultUpdate extends EverywhereChoice {
	nameplateSourceGuildId?: bigint | null;
}

/**
 * The row after `update`: each field it sets replaced (null clears it), the others kept. A flag code clears the
 * preset and a preset code the flag (one of the two, preset banners spec 4.3).
 */
export function mergeDefault(
	userId: bigint,
	previous: UserCosmeticsDefaultRow | null,
	update: DefaultUpdate,
	now: Date,
): UserCosmeticsDefaultRow {
	const next: UserCosmeticsDefaultRow = {
		user_id: userId,
		nameplate_id: previous?.nameplate_id ?? null,
		nameplate_source_guild_id: previous?.nameplate_source_guild_id ?? null,
		name_font_id: previous?.name_font_id ?? null,
		personal_slot: previous?.personal_slot ?? null,
		flag: previous?.flag ?? null,
		preset: previous?.preset ?? null,
		updated_at: now,
	};
	if (update.nameplateId !== undefined) {
		next.nameplate_id = update.nameplateId;
		next.nameplate_source_guild_id = update.nameplateId === null ? null : (update.nameplateSourceGuildId ?? null);
	}
	if (update.nameFontId !== undefined) next.name_font_id = update.nameFontId;
	if (update.personalSlot !== undefined) next.personal_slot = update.personalSlot;
	if (update.flag !== undefined) next.flag = update.flag;
	if (update.preset !== undefined) next.preset = update.preset;
	if (update.flag != null) next.preset = null;
	if (update.preset != null) next.flag = null;
	return next;
}

/** Whether a default row names nothing at all (it is then deleted rather than kept). */
export function defaultIsEmpty(row: UserCosmeticsDefaultRow): boolean {
	return (
		row.nameplate_id == null &&
		row.name_font_id == null &&
		row.personal_slot == null &&
		row.flag == null &&
		row.preset == null
	);
}

/**
 * Wears the user's default in a membership just made, and answers the member as it now is (the one given when
 * nothing was worn). Never throws: a join or a community creation is never refused, or left half done, because the
 * default could not be worn; the failure is logged with the ids only.
 */
export async function wearCosmeticsDefaultOnJoin(member: GuildMember): Promise<GuildMember> {
	return wearDefaultSafely(member.guildId, member.userId, member);
}

/** As `wearCosmeticsDefaultOnJoin`, for a caller that holds no member object (community creation). */
export async function wearCosmeticsDefaultForNewMember(guildId: GuildID, userId: UserID): Promise<void> {
	await wearDefaultSafely(guildId, userId, null);
}

async function wearDefaultSafely<T extends GuildMember | null>(
	guildId: GuildID,
	userId: UserID,
	fallback: T,
): Promise<GuildMember | T> {
	try {
		const {getCosmeticsService} = await import('@app/api/middleware/ServiceSingletons');
		return (await getCosmeticsService().wearDefaultOnJoin(guildId, userId)) ?? fallback;
	} catch (error) {
		Logger.warn(
			{error, guildId: guildId.toString(), userId: userId.toString()},
			'Failed to wear the cosmetics default in a new membership',
		);
		return fallback;
	}
}
