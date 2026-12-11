// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	isMessageRetentionDuration,
	MESSAGE_RETENTION_CHANNEL_OFF,
} from '@fluxer/constants/src/MessageRetentionConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {z} from 'zod';

const DURATIONS_TEXT =
	'86400 (1 day), 604800 (1 week), 2592000 (30 days), 7776000 (90 days), 15552000 (180 days) or 31536000 (365 days)';

/** A community's `message_retention_seconds` in a PATCH: `null` turns it off. */
export const GuildMessageRetentionSecondsInput = z
	.number()
	.int()
	.refine(isMessageRetentionDuration, ValidationErrorCodes.MESSAGE_RETENTION_INVALID_DURATION)
	.nullable()
	.describe(
		`Delete messages older than this many seconds in every channel that does not set its own value: ${DURATIONS_TEXT}. Null turns it off. Pinned messages are never deleted. Only on instances whose discovery lists features.message_retention`,
	);

/** A channel's `message_retention_seconds` in a PATCH: `null` uses the community's, `0` turns it off here. */
export const ChannelMessageRetentionSecondsInput = z
	.number()
	.int()
	.refine(
		(value) => value === MESSAGE_RETENTION_CHANNEL_OFF || isMessageRetentionDuration(value),
		ValidationErrorCodes.MESSAGE_RETENTION_INVALID_DURATION,
	)
	.nullable()
	.describe(
		`Delete messages of this channel (and of its threads and forum posts) older than this many seconds: ${DURATIONS_TEXT}. 0 turns it off here even when the community has a value; null uses the community's. Pinned messages are never deleted. Taken on text, announcement, voice, stage, forum and media channels; ignored on others. Only on instances whose discovery lists features.message_retention`,
	);

export const GuildMessageRetentionSecondsResponse = z
	.number()
	.int()
	.min(0)
	.max(2_147_483_647)
	.nullable()
	.describe(
		'Seconds after which messages are deleted in channels that do not set their own value, or null when off. Always sent by servers with features.message_retention',
	);

export const ChannelMessageRetentionSecondsResponse = z
	.number()
	.int()
	.min(0)
	.max(2_147_483_647)
	.nullable()
	.describe(
		"This channel's own message retention in seconds: null uses the community's, 0 is off here. Threads and forum posts follow their parent channel. Always sent on text, announcement, voice, stage, forum and media channels by servers with features.message_retention",
	);
