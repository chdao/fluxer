// SPDX-License-Identifier: AGPL-3.0-or-later

import type {UserID} from '@app/api/BrandedTypes';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import {assertAccountNotLimited} from '@app/api/user/AccountLimit';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import type {
	PresenceActivitiesPayload,
	PresenceActivityResponse,
} from '@fluxer/schema/src/domains/user/PresenceActivitySchemas';

/**
 * Validates the activities a gateway session wants to publish. The payload already passed
 * `PresenceActivitiesPayload` (names normalised like a custom status text, `started_at` in its
 * window); this adds what a custom status text also gets: the limited-account check and the
 * content moderation scan. A throw makes the gateway clear the session's activities.
 */
export class PresenceActivitiesValidator {
	constructor(private readonly userAccountRepository: UserRepository) {}

	async validate(userId: UserID, activities: PresenceActivitiesPayload): Promise<Array<PresenceActivityResponse>> {
		if (activities.length === 0) {
			return [];
		}
		const user = await this.userAccountRepository.findUnique(userId);
		if (user) assertAccountNotLimited(user);
		return activities.map((activity) => {
			contentModerationService.scanText(activity.name, {
				userId,
				guildId: null,
				channelId: null,
				messageId: null,
				surface: 'profile_field',
			});
			return activity.started_at === undefined
				? {type: activity.type, name: activity.name}
				: {type: activity.type, name: activity.name, started_at: activity.started_at};
		});
	}
}
