// SPDX-License-Identifier: AGPL-3.0-or-later

import {STEAM_APP_ID_MAX, STEAM_APP_ID_MIN} from '@fluxer/constants/src/GameIconConstants';
import {GameIconRef} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import {createStringType, NonNegativeSafeIntegerType} from '@fluxer/schema/src/primitives/SchemaPrimitives';
import {z} from 'zod';

/**
 * Presence activities ("Playing <name>"), carried per gateway session.
 *
 * A client sends `activities` in Identify's `presence` and in op 3; every presence object the
 * gateway emits carries `activities`. See fluxer_docs/src/content/docs/gateway/events.md (activity object).
 */

export const PresenceActivityTypes = {
	PLAYING: 0,
} as const;

export type PresenceActivityType = (typeof PresenceActivityTypes)[keyof typeof PresenceActivityTypes];

/** At most this many activities per session (and in a presence object). */
export const PRESENCE_ACTIVITIES_MAX = 1;
/** Same bound as a custom status text, counted after the same normalisation. */
export const PRESENCE_ACTIVITY_NAME_MAX_LENGTH = 128;
/**
 * A `started_at` up to this far ahead of the server's clock (a sender whose clock runs fast) is
 * clamped to the server's now; anything further ahead is refused.
 */
export const PRESENCE_ACTIVITY_STARTED_AT_MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
/** How far in the past `started_at` may be. */
export const PRESENCE_ACTIVITY_STARTED_AT_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

/** Clamps a slightly-future start to `now`; returns null for a start outside the window. */
export function normalizePresenceActivityStartedAt(startedAt: number, now: number): number | null {
	if (startedAt > now + PRESENCE_ACTIVITY_STARTED_AT_MAX_FUTURE_MS) return null;
	if (startedAt < now - PRESENCE_ACTIVITY_STARTED_AT_MAX_AGE_MS) return null;
	return Math.min(startedAt, now);
}

/** A parsed activity: `steam_app_id` is present only when it was well-formed. */
interface ValidatedPresenceActivityInput {
	type: typeof PresenceActivityTypes.PLAYING;
	name: string;
	started_at?: number | undefined;
	steam_app_id?: number;
}

/** One activity as a client sends it and as the API validates it for the gateway. */
export const PresenceActivityPayload = z
	.object({
		type: z.literal(PresenceActivityTypes.PLAYING).describe('Activity type: 0 is playing'),
		name: createStringType(1, PRESENCE_ACTIVITY_NAME_MAX_LENGTH).describe(
			'What is being played (1-128 characters, normalised like a custom status text)',
		),
		started_at: NonNegativeSafeIntegerType.nullish()
			.transform((value, ctx) => {
				if (value == null) return undefined;
				const normalized = normalizePresenceActivityStartedAt(value, Date.now());
				if (normalized === null) {
					ctx.addIssue({
						code: 'custom',
						message: 'started_at must be a Unix time in milliseconds within the last 365 days',
					});
					return z.NEVER;
				}
				return normalized;
			})
			.describe(
				'When the activity started, as Unix time in milliseconds. Optional; a start in the future is clamped to now',
			),
		// A malformed id drops only this key (spec 5.1), never the activity: `catch` here, the key removed below.
		steam_app_id: z
			.number()
			.int()
			.min(STEAM_APP_ID_MIN)
			.max(STEAM_APP_ID_MAX)
			.optional()
			.catch(undefined)
			.describe(
				'The Steam app id of the game, when the client detected it through Steam. Optional; used to look up the icon, never republished. A malformed id is ignored',
			),
	})
	.transform(
		({steam_app_id, ...activity}): ValidatedPresenceActivityInput =>
			steam_app_id === undefined ? activity : {...activity, steam_app_id},
	)
	.describe('A presence activity');

export type PresenceActivityPayload = z.infer<typeof PresenceActivityPayload>;

export const PresenceActivitiesPayload = z
	.array(PresenceActivityPayload)
	.max(PRESENCE_ACTIVITIES_MAX)
	.describe('The activities of one gateway session (at most one)');

export type PresenceActivitiesPayload = z.infer<typeof PresenceActivitiesPayload>;

/** One activity as the gateway publishes it inside a presence object. */
export const PresenceActivityResponse = z
	.object({
		type: z.number().int().describe('Activity type: 0 is playing'),
		name: z.string().describe('What is being played'),
		started_at: z
			.number()
			.int()
			.optional()
			.describe('When the activity started, as Unix time in milliseconds; absent when the sender shares no time'),
		icon: GameIconRef.optional().describe('The icon of the game; absent when the server has none'),
	})
	.describe('A presence activity');

export type PresenceActivityResponse = z.infer<typeof PresenceActivityResponse>;
