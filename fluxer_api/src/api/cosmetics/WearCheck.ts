// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID} from '@app/api/BrandedTypes';
import type {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {userMayWearFlagBanner} from '@app/api/cosmetics/FlagBannerAvailability';
import {userMayWearCosmetics} from '@app/api/cosmetics/MemberCosmeticsView';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {personalNameplateLimit} from '@app/api/cosmetics/PersonalNameplateAvailability';
import {userMayChoosePreset} from '@app/api/cosmetics/PersonalPresets';
import {userMayWearPresetBanner} from '@app/api/cosmetics/PresetBannerAvailability';
import type {CosmeticFontRow, NameplateByIdRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {Guild} from '@app/api/models/Guild';
import type {User} from '@app/api/models/User';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {
	INSTANCE_SCOPE,
	isFlagBannerCode,
	isPresetBannerCode,
	NAMEPLATE_FLAGS,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';

/** What a member asks to wear: an omitted field is unchanged, null takes the item off. */
export interface CosmeticsChoice {
	nameplateId?: bigint | null;
	nameFontId?: bigint | null;
	/** One of the caller's own personal banners (personal banners spec 5.3): the slot shown where displayed. */
	personalNameplateId?: bigint | null;
	/** A flag banner code (`FLAG_BANNER_ALL_CODES`, flag banners): drawn by clients, never a picture. */
	flag?: string | null;
	/**
	 * A preset banner code (`PRESET_BANNER_CODES`, preset name banners): drawn by clients from a recipe they ship.
	 * The member row keeps at most one of a flag and a preset (`refusesFlagAndPreset`, and the row builder).
	 */
	preset?: string | null;
}

/**
 * Whether a choice names both a flag banner and a preset banner code (preset banners spec 4.3): refused whole with
 * `INVALID_FORM_BODY` on `preset`, before anything is counted or written. `null` beside a code is not "both".
 */
export function refusesFlagAndPreset(choice: CosmeticsChoice): boolean {
	return choice.flag != null && choice.preset != null;
}

export type WearError =
	| 'UNKNOWN_NAMEPLATE'
	| 'UNKNOWN_COSMETIC_FONT'
	| 'NAMEPLATE_BLOCKED_IN_GUILD'
	| 'MISSING_PERMISSIONS'
	/** A flag banner code that is not listed: reachable only from a job (requests are checked by their schema). */
	| 'INVALID_FLAG'
	/**
	 * A preset banner code that is not listed, or a personal one the user does not own (the same answer, so nobody can
	 * tell the two apart): reachable only from a job (requests are checked by their schema, per requester).
	 */
	| 'INVALID_PRESET'
	/** Both a flag and a preset code in one choice (`refusesFlagAndPreset`). */
	| 'FLAG_AND_PRESET';

/**
 * The checked choice. `nameplate`, `personal` and `font` follow the choice: undefined is unchanged, null takes the
 * item off, a row is what to wear.
 */
export type WearOutcome =
	| {
			ok: true;
			nameplate?: NameplateByIdRow | null;
			personal?: NameplateByIdRow | null;
			font?: CosmeticFontRow | null;
			flag?: string | null;
			preset?: string | null;
	  }
	| {ok: false; error: WearError};

/**
 * The checked "set everywhere" choice: `guildIds` are the communities to write, `skippedGuildIds` the ones that
 * block a chosen banner, and `hiddenGuildIds` those of `guildIds` that do not display personal banners (only when
 * a personal banner is chosen) or do not display banners of other communities (when another community's banner is
 * chosen, #1541): written, but not shown there.
 */
export type EverywhereOutcome =
	| {
			ok: true;
			outcome: WearOutcome & {ok: true};
			guildIds: Array<bigint>;
			skippedGuildIds: Array<bigint>;
			hiddenGuildIds: Array<bigint>;
	  }
	| {ok: false; error: WearError};

/** What a target community's check needs: its blocklist (step 3, P4). */
type BlocklistOf = (row: NameplateByIdRow) => Promise<boolean>;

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
		let target: Promise<Guild | null> | null = null;
		return this.check(userId, choice, async (row) => {
			// Step 3 and P4: the target community has not blocked it (read once for both banners).
			target ??= this.guildRepository.findUnique(createGuildID(targetGuildId));
			if ((await target)?.nameplateBlocklist.has(row.nameplate_id)) return true;
			// Its source keeps its banners inside it (#1541): refused like a block outside the source.
			return row.guild_id !== targetGuildId && (await this.keptInsideSource(row));
		});
	}

	/**
	 * Whether `row` is a community banner whose community keeps its banners inside it (`NO_WEAR_ELSEWHERE`, #1541),
	 * so it may be worn only there. Never true for an instance or personal banner.
	 */
	private async keptInsideSource(row: NameplateByIdRow): Promise<boolean> {
		if (row.guild_id === INSTANCE_SCOPE || row.guild_id === PERSONAL_SCOPE) return false;
		const source = await this.guildRepository.findUnique(createGuildID(row.guild_id));
		return source != null && (source.nameplateFlags & NAMEPLATE_FLAGS.NO_WEAR_ELSEWHERE) !== 0;
	}

	/**
	 * The wear check for "set everywhere" (spec 5.6): steps 1, 2, 4 and 5 (and P1-P3) once, since they do not depend
	 * on the target, then step 3 (and P4) for each community. A community that blocks a chosen banner is skipped,
	 * not an error; any other refusal refuses the whole request. A community that hides personal banners is written
	 * (the display switch never refuses a save, personal banners spec 5.3) and counted in `hiddenGuildIds`.
	 */
	async checkWearEverywhere(
		userId: bigint,
		targetGuildIds: ReadonlyArray<bigint>,
		choice: CosmeticsChoice,
	): Promise<EverywhereOutcome> {
		const outcome = await this.check(userId, choice, async () => false);
		if (!outcome.ok) return outcome;
		const worn = [outcome.nameplate, outcome.personal].filter((row): row is NameplateByIdRow => row != null);
		if (worn.length === 0 || targetGuildIds.length === 0) {
			return {ok: true, outcome, guildIds: [...targetGuildIds], skippedGuildIds: [], hiddenGuildIds: []};
		}
		const targets = await this.guildRepository.listGuilds(targetGuildIds.map((id) => createGuildID(id)));
		// A community banner kept inside its source (#1541) is skipped everywhere but there, like a block.
		const keptInside = outcome.nameplate != null && (await this.keptInsideSource(outcome.nameplate));
		const blocking = new Set(
			targets
				.filter(
					(guild) =>
						worn.some((row) => guild.nameplateBlocklist.has(row.nameplate_id)) ||
						(keptInside && guild.id !== outcome.nameplate!.guild_id),
				)
				.map((guild) => guild.id),
		);
		// Written but not shown there: the personal banner where personal banners are hidden, else a community banner
		// where banners of other communities are hidden (#1541).
		const foreign =
			outcome.nameplate != null && outcome.nameplate.guild_id !== INSTANCE_SCOPE ? outcome.nameplate : null;
		const hiding = new Set(
			targets
				.filter((guild) =>
					outcome.personal
						? (guild.nameplateFlags & NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES) !== 0
						: foreign != null &&
							guild.id !== foreign.guild_id &&
							(guild.nameplateFlags & NAMEPLATE_FLAGS.HIDE_EXTERNAL_NAMEPLATES) !== 0,
				)
				.map((guild) => guild.id),
		);
		const guildIds = targetGuildIds.filter((id) => !blocking.has(createGuildID(id)));
		return {
			ok: true,
			outcome,
			guildIds,
			skippedGuildIds: targetGuildIds.filter((id) => blocking.has(createGuildID(id))),
			hiddenGuildIds: guildIds.filter((id) => hiding.has(createGuildID(id))),
		};
	}

	/**
	 * Steps 1-5 in order, then the personal steps P2-P4 (P1 is step 4, shared); `isBlocked` is step 3 and P4, asked
	 * only for a banner that passed the steps before it.
	 */
	private async check(userId: bigint, choice: CosmeticsChoice, isBlocked: BlocklistOf): Promise<WearOutcome> {
		const wantsNameplate = choice.nameplateId != null;
		const wantsFont = choice.nameFontId != null;
		const wantsPersonal = choice.personalNameplateId != null;
		const wantsFlag = choice.flag != null;
		const wantsPreset = choice.preset != null;
		if (wantsFlag && wantsPreset) return {ok: false, error: 'FLAG_AND_PRESET'};
		let user: User | null = null;
		// Taking things off is always allowed, even with the feature off.
		if (wantsNameplate || wantsFont || wantsPersonal || wantsFlag || wantsPreset) {
			// Step 4 (and P1). Checked first: it refuses whatever is asked, so it reveals nothing about the ids.
			user = await this.userRepository.findUnique(createUserID(userId));
			if (!userMayWearCosmetics(user)) return {ok: false, error: 'MISSING_PERMISSIONS'};
		}
		// Flag banners: `feature_flag_banners` on for the user and no `no_flag_banners` trait, else the whole save is
		// refused. Checked before any id is read, so it reveals nothing either. The code itself is checked by the
		// request schema, and again here for the "set everywhere" job, which reads it back from the cache.
		if (wantsFlag) {
			if (!user || !userMayWearFlagBanner(user) || user.traits.has(UserTraits.NO_FLAG_BANNERS)) {
				return {ok: false, error: 'MISSING_PERMISSIONS'};
			}
			if (!isFlagBannerCode(choice.flag)) return {ok: false, error: 'INVALID_FLAG'};
		}
		// Preset banners: `feature_preset_banners` on for the user, else the whole save is refused, before any id is
		// read. No trait (preset banners spec D6). The code is checked by the request schema, and again here. A
		// personal code from anyone but its owners is refused as a code that does not exist (`PersonalPresets`).
		if (wantsPreset) {
			if (!user || !userMayWearPresetBanner(user)) return {ok: false, error: 'MISSING_PERMISSIONS'};
			if (!isPresetBannerCode(choice.preset) || !userMayChoosePreset(userId, choice.preset)) {
				return {ok: false, error: 'INVALID_PRESET'};
			}
		}
		let nameplate: NameplateByIdRow | null | undefined = choice.nameplateId === null ? null : undefined;
		if (wantsNameplate) {
			// Step 1: the banner exists and is available.
			const row = await this.nameplates.getById(choice.nameplateId!);
			if (!row?.available) return {ok: false, error: 'UNKNOWN_NAMEPLATE'};
			// A personal banner is worn only in the personal slot. Old code refuses it too: it asks for membership
			// of guild PERSONAL_SCOPE, which nobody has.
			if (row.guild_id === PERSONAL_SCOPE) return {ok: false, error: 'UNKNOWN_NAMEPLATE'};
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
		let personal: NameplateByIdRow | null | undefined = choice.personalNameplateId === null ? null : undefined;
		if (wantsPersonal) {
			const refusal = await this.checkPersonal(userId, user, choice.personalNameplateId!, isBlocked);
			if (typeof refusal === 'string') return {ok: false, error: refusal};
			personal = refusal;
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
		if (personal !== undefined) outcome.personal = personal;
		if (font !== undefined) outcome.font = font;
		if (choice.flag !== undefined) outcome.flag = choice.flag;
		if (choice.preset !== undefined) outcome.preset = choice.preset;
		return outcome;
	}

	/**
	 * P2-P4 (personal banners spec 5.3) for a personal banner id, after P1: the checked row, or the refusal.
	 * - P2: an available personal row (`PERSONAL_SCOPE`) owned by the caller, else `UNKNOWN_NAMEPLATE`, the same
	 *   answer for another user's banner, a community banner and an id that does not exist.
	 * - P3: the trait `no_personal_nameplates` is absent and the slot is below the caller's `max_personal_nameplates`,
	 *   else `MISSING_PERMISSIONS`.
	 * - P4: the target community does not block it, else `NAMEPLATE_BLOCKED_IN_GUILD`.
	 */
	private async checkPersonal(
		userId: bigint,
		user: User | null,
		nameplateId: bigint,
		isBlocked: BlocklistOf,
	): Promise<NameplateByIdRow | WearError> {
		const row = await this.nameplates.getById(nameplateId);
		if (!row?.available || row.guild_id !== PERSONAL_SCOPE || row.owner_id !== userId || row.slot == null) {
			return 'UNKNOWN_NAMEPLATE';
		}
		if (!user || user.traits.has(UserTraits.NO_PERSONAL_NAMEPLATES)) return 'MISSING_PERMISSIONS';
		if (row.slot >= personalNameplateLimit(user)) return 'MISSING_PERMISSIONS';
		if (await isBlocked(row)) return 'NAMEPLATE_BLOCKED_IN_GUILD';
		return row;
	}
}
