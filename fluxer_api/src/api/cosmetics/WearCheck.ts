// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import type {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {userMayWearCosmetics} from '@app/api/cosmetics/MemberCosmeticsView';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {CosmeticFontRow, NameplateByIdRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';

/** What a member asks to wear: an omitted field is unchanged, null takes the item off. */
export interface CosmeticsChoice {
	nameplateId?: bigint | null;
	nameFontId?: bigint | null;
}

export type WearError =
	| 'UNKNOWN_NAMEPLATE'
	| 'UNKNOWN_COSMETIC_FONT'
	| 'NAMEPLATE_BLOCKED_IN_GUILD'
	| 'MISSING_PERMISSIONS';

/**
 * The checked choice. `nameplate` and `font` follow the choice: undefined is unchanged, null takes the item
 * off, a row is what to wear.
 */
export type WearOutcome =
	| {ok: true; nameplate?: NameplateByIdRow | null; font?: CosmeticFontRow | null}
	| {ok: false; error: WearError};

/**
 * The checked "set everywhere" choice: `guildIds` are the communities to write, `skippedGuildIds` the ones that
 * block the banner.
 */
export type EverywhereOutcome =
	| {
			ok: true;
			outcome: WearOutcome & {ok: true};
			guildIds: Array<bigint>;
			skippedGuildIds: Array<bigint>;
	  }
	| {ok: false; error: WearError};

/**
 * The wear check (spec 5.4 steps 1-5), done per target community by `PUT @me/cosmetics` and "set everywhere".
 * It does not check that the user is a member of the target community: the caller does.
 */
export class WearCheck {
	constructor(
		private readonly nameplates: Pick<NameplateRepository, 'getById'>,
		private readonly fonts: Pick<CosmeticFontRepository, 'get'>,
		private readonly gatewayService: Pick<IGatewayService, 'hasGuildMember'>,
		private readonly guildRepository: Pick<GuildRepository, 'findUnique' | 'listGuilds'>,
		private readonly userRepository: Pick<UserRepository, 'findUnique'>,
	) {}

	async checkWear(userId: bigint, targetGuildId: bigint, choice: CosmeticsChoice): Promise<WearOutcome> {
		return this.check(userId, choice, async (row) => {
			// Step 3: the target community has not blocked it.
			const target = await this.guildRepository.findUnique(createGuildID(targetGuildId));
			return target?.nameplateBlocklist.has(row.nameplate_id) ?? false;
		});
	}

	/**
	 * The wear check for "set everywhere" (spec 5.6): steps 1, 2, 4 and 5 once, since they do not depend on the
	 * target, then step 3 for each community. A community that blocks the banner is skipped, not an error; any
	 * other refusal refuses the whole request.
	 */
	async checkWearEverywhere(
		userId: bigint,
		targetGuildIds: ReadonlyArray<bigint>,
		choice: CosmeticsChoice,
	): Promise<EverywhereOutcome> {
		const outcome = await this.check(userId, choice, async () => false);
		if (!outcome.ok) return outcome;
		const nameplate = outcome.nameplate;
		if (!nameplate || targetGuildIds.length === 0) {
			return {ok: true, outcome, guildIds: [...targetGuildIds], skippedGuildIds: []};
		}
		const targets = await this.guildRepository.listGuilds(targetGuildIds.map((id) => createGuildID(id)));
		const blocking = new Set(
			targets.filter((guild) => guild.nameplateBlocklist.has(nameplate.nameplate_id)).map((guild) => guild.id),
		);
		return {
			ok: true,
			outcome,
			guildIds: targetGuildIds.filter((id) => !blocking.has(createGuildID(id))),
			skippedGuildIds: targetGuildIds.filter((id) => blocking.has(createGuildID(id))),
		};
	}

	/** Steps 1-5 in order; `isBlocked` is step 3, asked only for a banner that passed steps 1 and 2. */
	private async check(
		userId: bigint,
		choice: CosmeticsChoice,
		isBlocked: (row: NameplateByIdRow) => Promise<boolean>,
	): Promise<WearOutcome> {
		const wantsNameplate = choice.nameplateId != null;
		const wantsFont = choice.nameFontId != null;
		// Taking things off is always allowed, even with the feature off.
		if (wantsNameplate || wantsFont) {
			// Step 4. Checked first: it refuses whatever is asked, so it reveals nothing about the ids.
			const user = await this.userRepository.findUnique(createUserID(userId));
			if (!userMayWearCosmetics(user)) return {ok: false, error: 'MISSING_PERMISSIONS'};
		}
		let nameplate: NameplateByIdRow | null | undefined = choice.nameplateId === null ? null : undefined;
		if (wantsNameplate) {
			// Step 1: the banner exists and is available.
			const row = await this.nameplates.getById(choice.nameplateId!);
			if (!row?.available) return {ok: false, error: 'UNKNOWN_NAMEPLATE'};
			// Step 2: a community banner needs current membership of its community. A non-member gets the same
			// answer as for an id that does not exist, so the banner's existence is not revealed.
			if (row.guild_id !== INSTANCE_SCOPE) {
				const isMember = await this.gatewayService.hasGuildMember({
					guildId: createGuildID(row.guild_id),
					userId: createUserID(userId),
				});
				if (!isMember) return {ok: false, error: 'UNKNOWN_NAMEPLATE'};
			}
			if (await isBlocked(row)) return {ok: false, error: 'NAMEPLATE_BLOCKED_IN_GUILD'};
			nameplate = row;
		}
		let font: CosmeticFontRow | null | undefined = choice.nameFontId === null ? null : undefined;
		if (wantsFont) {
			// Step 5: the instance font exists and is available.
			const row = await this.fonts.get(choice.nameFontId!);
			if (!row?.available) return {ok: false, error: 'UNKNOWN_COSMETIC_FONT'};
			font = row;
		}
		const outcome: WearOutcome = {ok: true};
		if (nameplate !== undefined) outcome.nameplate = nameplate;
		if (font !== undefined) outcome.font = font;
		return outcome;
	}
}
