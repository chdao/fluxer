// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';
import type {PersonalClearJob} from '@app/api/cosmetics/CosmeticsCleanup';
import {forgetCachedNameplateSource} from '@app/api/cosmetics/MemberCosmeticsView';
import {PersonalLedger, type PersonalRetirement} from '@app/api/cosmetics/PersonalRetirement';
import {Logger} from '@app/api/Logger';
import type {Guild} from '@app/api/models/Guild';
import {
	NAMEPLATE_FLAG_FLIPS,
	NAMEPLATE_FLAGS,
	NAMEPLATE_FLAGS_SUPPORTED,
} from '@fluxer/constants/src/CosmeticsConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {RateLimitError} from '@fluxer/errors/src/domains/core/RateLimitError';
import type {IRateLimitService} from '@pkgs/rate_limit/src/IRateLimitService';

export interface PersonalDisplaySwitchDeps {
	rateLimit: Pick<IRateLimitService, 'checkLimit'>;
	ledger: Pick<PersonalRetirement, 'ledgerAdd'>;
	/** Queues a personal job on the clearing task, with no delay. */
	queueJob(job: PersonalClearJob): Promise<void>;
}

/** The walks a committed change records: each a ledger score, present when its bit changed. */
export interface DisplayWalks {
	/** Bit 0 (`HIDE_PERSONAL_NAMEPLATES`) changed: the `personal_display_changed` walk. */
	personal?: number;
	/** Bit 2 (`HIDE_FLAGS`) changed: the `flag_display_changed` walk (flag banners). */
	flags?: number;
	/** Bit 1 (`HIDE_EXTERNAL_NAMEPLATES`) changed: the `external_display_changed` walk (#1541). */
	external?: number;
	/** Bit 4 (`NO_WEAR_ELSEWHERE`) was set: the `wear_elsewhere_disabled` walk (#1541). */
	wearElsewhere?: number;
}

/**
 * A community's display switches for personal banners (personal banners spec 5.4, Amended; plan Decision 10) and
 * flag banners (charles/fluxer-native#1528): the `nameplate_flags` field of `PATCH /guilds/{g}`, which the guild
 * route already guards with `MANAGE_GUILD`.
 * - A request sets only the bits its `nameplate_flags_mask` names (1, 4 or 5; absent means 1, bit 0 alone, which
 *   is what released clients send), and a bit set outside the mask is refused. Every other stored bit is kept.
 * - A change of bit 0, bit 2 or both costs one of the community's `NAMEPLATE_FLAG_FLIPS`; a PATCH that changes
 *   neither costs nothing.
 * - Each changed bit is recorded on the ledger before the guild row is written, then queues its walk: bit 0 one
 *   `personal_display_changed` job (every personal wearer there), bit 2 one `flag_display_changed` job (every member
 *   wearing a flag there). Each re-sends the member updates built with the flags as they are at that moment. No
 *   member row is written and no choice is lost.
 *
 * The guild update calls `prepare` (validation only), `commit` right before the row write, and `changed` once the
 * row is written, whether or not `GUILD_UPDATE` went out.
 */
/** The bits a `nameplate_flags` request without `nameplate_flags_mask` sets: bit 0 only, as before flag banners. */
export const LEGACY_NAMEPLATE_FLAGS_MASK = NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES;

export class PersonalDisplaySwitch {
	constructor(private readonly deps: PersonalDisplaySwitchDeps) {}

	/**
	 * The value to store for a request's `nameplate_flags` and `nameplate_flags_mask`, or undefined when there is
	 * nothing to write (no field, or the same value as stored). The mask names the bits the request sets: a non-empty
	 * subset of `NAMEPLATE_FLAGS_SUPPORTED` (1, 4 or 5). Absent, it is `LEGACY_NAMEPLATE_FLAGS_MASK` (bit 0), exactly
	 * the behaviour before flag banners, so a client that knows only bit 0 (and sends 0 or 1) never changes bit 2. The
	 * stored value becomes `(stored & ~mask) | (requested & mask)`. Throws `INVALID_FORM_BODY` on `nameplate_flags`
	 * for a bit set outside the mask, and on `nameplate_flags_mask` for a mask without `nameplate_flags` or outside the
	 * supported bits. Counts nothing: a value it returns goes through `commit` before it is written.
	 */
	prepare(
		guild: Pick<Guild, 'nameplateFlags'>,
		requested: number | undefined,
		requestedMask?: number,
	): number | undefined {
		if (requested === undefined) {
			if (requestedMask !== undefined) {
				throw InputValidationError.fromCode('nameplate_flags_mask', ValidationErrorCodes.INVALID_FORMAT);
			}
			return undefined;
		}
		const mask = requestedMask ?? LEGACY_NAMEPLATE_FLAGS_MASK;
		if (mask === 0 || (mask & ~NAMEPLATE_FLAGS_SUPPORTED) !== 0) {
			throw InputValidationError.fromCode('nameplate_flags_mask', ValidationErrorCodes.INVALID_FORMAT);
		}
		if ((requested & ~mask) !== 0) {
			throw InputValidationError.fromCode('nameplate_flags', ValidationErrorCodes.INVALID_FORMAT);
		}
		const stored = guild.nameplateFlags;
		const next = (stored & ~mask) | (requested & mask);
		return next === stored ? undefined : next;
	}

	/**
	 * Right before the guild row is written with a value `prepare` returned (`next`, over `stored`): takes one of the
	 * community's flips (the 429 a route limit answers when they are used) and records the walk of each changed bit on
	 * the ledger, so that neither a failed `GUILD_UPDATE` nor a crash after the write loses it. Throws when either
	 * fails, and the row is then not written. A ledger entry for a write that later fails costs one harmless walk.
	 */
	async commit(guildId: GuildID, stored: number, next: number): Promise<DisplayWalks> {
		await this.takeFlip(guildId);
		const changed = stored ^ next;
		const walks: DisplayWalks = {};
		if ((changed & NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES) !== 0) {
			walks.personal = await this.deps.ledger.ledgerAdd(PersonalLedger.display(guildId));
		}
		if ((changed & NAMEPLATE_FLAGS.HIDE_FLAGS) !== 0) {
			walks.flags = await this.deps.ledger.ledgerAdd(PersonalLedger.flagDisplay(guildId));
		}
		if ((changed & NAMEPLATE_FLAGS.HIDE_EXTERNAL_NAMEPLATES) !== 0) {
			walks.external = await this.deps.ledger.ledgerAdd(PersonalLedger.externalDisplay(guildId));
		}
		// Only when set: cleared, nobody wears its banners elsewhere any more, and members may choose them again.
		if ((changed & next & NAMEPLATE_FLAGS.NO_WEAR_ELSEWHERE) !== 0) {
			walks.wearElsewhere = await this.deps.ledger.ledgerAdd(PersonalLedger.wearElsewhere(guildId));
		}
		return walks;
	}

	/**
	 * After the guild row is written with a committed value: queues each walk's job. Never throws: the setting is
	 * already saved, and a queue that failed is queued again by the cron from the ledger.
	 */
	async changed(guildId: GuildID, walks: DisplayWalks): Promise<void> {
		// This process shows the community's banners elsewhere (or not) at once; others within `SOURCE_CACHE_TTL_MS`.
		forgetCachedNameplateSource(guildId);
		if (walks.personal !== undefined) {
			try {
				await this.deps.queueJob({kind: 'personal_display_changed', guildId, ledgerAt: walks.personal});
			} catch (error) {
				Logger.error(
					{error, guildId: guildId.toString()},
					'Failed to queue the personal banner display walk; the ledger queues it again',
				);
			}
		}
		if (walks.flags !== undefined) {
			try {
				await this.deps.queueJob({kind: 'flag_display_changed', guildId, ledgerAt: walks.flags});
			} catch (error) {
				Logger.error(
					{error, guildId: guildId.toString()},
					'Failed to queue the flag banner display walk; the ledger queues it again',
				);
			}
		}
		if (walks.external !== undefined) {
			try {
				await this.deps.queueJob({kind: 'external_display_changed', guildId, ledgerAt: walks.external});
			} catch (error) {
				Logger.error(
					{error, guildId: guildId.toString()},
					'Failed to queue the external banner display walk; the ledger queues it again',
				);
			}
		}
		if (walks.wearElsewhere !== undefined) {
			try {
				await this.deps.queueJob({kind: 'wear_elsewhere_disabled', guildId, ledgerAt: walks.wearElsewhere});
			} catch (error) {
				Logger.error(
					{error, guildId: guildId.toString()},
					'Failed to queue the walk taking banners off other communities; the ledger queues it again',
				);
			}
		}
	}

	private async takeFlip(guildId: GuildID): Promise<void> {
		const result = await this.deps.rateLimit.checkLimit({
			identifier: `nameplate_flags:${guildId}`,
			maxAttempts: NAMEPLATE_FLAG_FLIPS.limit,
			windowMs: NAMEPLATE_FLAG_FLIPS.windowMs,
		});
		if (result.allowed) return;
		throw new RateLimitError({
			retryAfter: result.retryAfter,
			retryAfterDecimal: result.retryAfterDecimal,
			limit: result.limit,
			resetTime: result.resetTime,
			resetAfterDecimal: result.resetAfterDecimal,
			scope: 'shared',
		});
	}
}
