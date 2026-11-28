// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';
import type {PersonalClearJob} from '@app/api/cosmetics/CosmeticsCleanup';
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

/**
 * A community's display switch for personal banners (personal banners spec 5.4, Amended; plan Decision 10): the
 * `nameplate_flags` field of `PATCH /guilds/{g}`, which the guild route already guards with `MANAGE_GUILD`.
 * - Only `NAMEPLATE_FLAGS_SUPPORTED` (bit 0) may be set in a request until #1494; any other bit is refused, and the
 *   bits the stored value has outside it are kept, so a client that sends back what it received loses nothing.
 * - A change of bit 0 costs one of the community's `NAMEPLATE_FLAG_FLIPS` (each one walks every personal wearer
 *   there); a PATCH that does not change it costs nothing.
 * - A change queues one `personal_display_changed` job, on the ledger first, which re-sends each wearer's member
 *   update built with the flag as it is at that moment. No member row is written and no choice is lost.
 */
export class PersonalDisplaySwitch {
	constructor(private readonly deps: PersonalDisplaySwitchDeps) {}

	/**
	 * The value to store for a request's `nameplate_flags`, or undefined when there is nothing to write (no field, or
	 * the same value as stored). Throws `INVALID_FORM_BODY` for a bit other than bit 0 and the 429 a route limit
	 * answers when the community has used its flips; either way nothing is counted or written.
	 */
	async prepare(
		guild: Pick<Guild, 'id' | 'nameplateFlags'>,
		requested: number | undefined,
	): Promise<number | undefined> {
		if (requested === undefined) return undefined;
		if ((requested & ~NAMEPLATE_FLAGS_SUPPORTED) !== 0) {
			throw InputValidationError.fromCode('nameplate_flags', ValidationErrorCodes.INVALID_FORMAT);
		}
		const stored = guild.nameplateFlags;
		const next = (stored & ~NAMEPLATE_FLAGS_SUPPORTED) | (requested & NAMEPLATE_FLAGS_SUPPORTED);
		if (next === stored) return undefined;
		await this.takeFlip(guild.id);
		return next;
	}

	/**
	 * After the guild row is written and `GUILD_UPDATE` sent: when bit 0 changed, the ledger entry, then the walk's job.
	 * Never throws: the setting is already saved. A queue that failed is queued again by the cron from the ledger; a
	 * ledger write that failed still queues the job (it only loses the retry).
	 */
	async changed(guildId: GuildID, previous: number, next: number): Promise<void> {
		if (((previous ^ next) & NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES) === 0) return;
		try {
			await this.deps.ledger.ledgerAdd(PersonalLedger.display(guildId));
		} catch (error) {
			Logger.error({error, guildId: guildId.toString()}, 'Failed to record the personal banner display walk');
		}
		try {
			await this.deps.queueJob({kind: 'personal_display_changed', guildId});
		} catch (error) {
			Logger.error(
				{error, guildId: guildId.toString()},
				'Failed to queue the personal banner display walk; the ledger queues it again',
			);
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
