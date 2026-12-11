// SPDX-License-Identifier: AGPL-3.0-or-later

import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import {
	effectiveMessageRetentionSeconds,
	isMessageRetentionDuration,
	MESSAGE_RETENTION_CHANNEL_TYPES,
	MESSAGE_RETENTION_DURATIONS_SECONDS,
} from '@fluxer/constants/src/MessageRetentionConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {describe, expect, it} from 'vitest';

const DAY = 86_400;
const WEEK = 604_800;

describe('message retention constants', () => {
	it('allows exactly the six durations of the contract', () => {
		expect(MESSAGE_RETENTION_DURATIONS_SECONDS).toEqual([
			86_400, 604_800, 2_592_000, 7_776_000, 15_552_000, 31_536_000,
		]);
		for (const value of MESSAGE_RETENTION_DURATIONS_SECONDS) expect(isMessageRetentionDuration(value)).toBe(true);
		for (const value of [0, -1, 1, 3600, 86_401, 31_536_001]) expect(isMessageRetentionDuration(value)).toBe(false);
	});

	it('resolves the effective value: channel null inherits, 0 is off, a value wins', () => {
		const cases: Array<[number | null, number | null, number | null]> = [
			[null, null, null],
			[null, WEEK, WEEK],
			[0, null, null],
			[0, WEEK, null],
			[DAY, null, DAY],
			[DAY, WEEK, DAY],
			[WEEK, DAY, WEEK],
		];
		for (const [channel, guild, expected] of cases) {
			expect(effectiveMessageRetentionSeconds(channel, guild), `channel ${channel} guild ${guild}`).toBe(expected);
		}
		expect(effectiveMessageRetentionSeconds(undefined, undefined)).toBeNull();
	});

	it('covers the channel types that hold messages or threads', () => {
		expect([...MESSAGE_RETENTION_CHANNEL_TYPES].sort((a, b) => a - b)).toEqual(
			[
				ChannelTypes.GUILD_TEXT,
				ChannelTypes.GUILD_VOICE,
				ChannelTypes.GUILD_ANNOUNCEMENT,
				ChannelTypes.GUILD_STAGE_VOICE,
				ChannelTypes.GUILD_FORUM,
				ChannelTypes.GUILD_MEDIA,
			].sort((a, b) => a - b),
		);
	});

	it('takes the next free fork audit action and its own error code', () => {
		expect(AuditLogActionType.MESSAGE_RETENTION_DELETE).toBe(136);
		expect(ValidationErrorCodes.MESSAGE_RETENTION_INVALID_DURATION).toBe('MESSAGE_RETENTION_INVALID_DURATION');
	});
});
