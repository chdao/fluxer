// SPDX-License-Identifier: AGPL-3.0-or-later

import type {UserID} from '@app/api/BrandedTypes';
import {userMayUseGameIcons} from '@app/api/game_icons/GameIconAvailability';
import type {GameIconService} from '@app/api/game_icons/GameIconService';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import {Logger} from '@app/api/Logger';
import {assertAccountNotLimited} from '@app/api/user/AccountLimit';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import type {LoggerInterface} from '@fluxer/logger/src/LoggerInterface';
import type {GameIconRef} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import type {
	PresenceActivitiesPayload,
	PresenceActivityResponse,
} from '@fluxer/schema/src/domains/user/PresenceActivitySchemas';

/**
 * Validates the activities a gateway session wants to publish. The payload already passed
 * `PresenceActivitiesPayload` (names normalised like a custom status text, `started_at` in its
 * window, a malformed `steam_app_id` dropped); this adds what a custom status text also gets: the
 * limited-account check and the content moderation scan. A throw makes the gateway clear the
 * session's activities.
 *
 * Game icons (spec 6.3): after every name passed, an entry with `steam_app_id` gets `icon` from the
 * icon service when the user's `feature_game_icons` is on. The answer never carries `steam_app_id`,
 * and an icon failure only leaves `icon` out.
 */
export class PresenceActivitiesValidator {
	constructor(
		private readonly userAccountRepository: UserRepository,
		private readonly gameIconService: GameIconService,
		private readonly logger: LoggerInterface = Logger,
	) {}

	async validate(userId: UserID, activities: PresenceActivitiesPayload): Promise<Array<PresenceActivityResponse>> {
		if (activities.length === 0) {
			return [];
		}
		const user = await this.userAccountRepository.findUnique(userId);
		if (user) assertAccountNotLimited(user);
		const validated = activities.map((activity) => {
			contentModerationService.scanText(activity.name, {
				userId,
				guildId: null,
				channelId: null,
				messageId: null,
				surface: 'profile_field',
			});
			const response: PresenceActivityResponse =
				activity.started_at === undefined
					? {type: activity.type, name: activity.name}
					: {type: activity.type, name: activity.name, started_at: activity.started_at};
			return {response, steamAppId: activity.steam_app_id};
		});
		if (!validated.some(({steamAppId}) => steamAppId !== undefined) || !userMayUseGameIcons(user)) {
			return validated.map(({response}) => response);
		}
		return Promise.all(
			validated.map(async ({response, steamAppId}) => {
				if (steamAppId === undefined) return response;
				const icon = await this.resolveIcon(userId, steamAppId);
				return icon ? {...response, icon} : response;
			}),
		);
	}

	/** The service's answer, or null on any error: an icon never fails the activity. */
	private async resolveIcon(userId: UserID, steamAppId: number): Promise<GameIconRef | null> {
		try {
			return await this.gameIconService.resolveForValidation(userId, steamAppId);
		} catch (error) {
			// Without the user id (spec 5.4): no log line pairs a user with an app.
			this.logger.warn(
				{error, source: 'steam', app_id: steamAppId},
				'Game icon lookup failed during activity validation',
			);
			return null;
		}
	}
}
