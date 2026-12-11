// SPDX-License-Identifier: AGPL-3.0-or-later

import {MESSAGE_RETENTION_DURATIONS_SECONDS} from '@fluxer/constants/src/MessageRetentionConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {ChannelUpdateRequest} from '@fluxer/schema/src/domains/channel/ChannelRequestSchemas';
import {GuildUpdateRequest} from '@fluxer/schema/src/domains/guild/GuildRequestSchemas';
import {
	ChannelMessageRetentionSecondsInput,
	GuildMessageRetentionSecondsInput,
} from '@fluxer/schema/src/primitives/MessageRetentionValidators';
import {describe, expect, it} from 'vitest';

function refusal(result: {success: boolean; error?: {issues: Array<{message: string; path: Array<PropertyKey>}>}}) {
	expect(result.success).toBe(false);
	return result.error!.issues.map((issue) => ({message: issue.message, path: issue.path.join('.')}));
}

describe('message_retention_seconds input', () => {
	it('guild: null or an allowed duration; 0 and anything else refused with the retention code', () => {
		expect(GuildMessageRetentionSecondsInput.parse(null)).toBeNull();
		for (const value of MESSAGE_RETENTION_DURATIONS_SECONDS) {
			expect(GuildMessageRetentionSecondsInput.parse(value)).toBe(value);
		}
		for (const value of [0, 1, 3600, 86_401]) {
			expect(refusal(GuildMessageRetentionSecondsInput.safeParse(value))).toEqual([
				{message: ValidationErrorCodes.MESSAGE_RETENTION_INVALID_DURATION, path: ''},
			]);
		}
		expect(GuildMessageRetentionSecondsInput.safeParse('86400').success).toBe(false);
		expect(GuildMessageRetentionSecondsInput.safeParse(86_400.5).success).toBe(false);
	});

	it('channel: null, 0 or an allowed duration', () => {
		expect(ChannelMessageRetentionSecondsInput.parse(null)).toBeNull();
		expect(ChannelMessageRetentionSecondsInput.parse(0)).toBe(0);
		expect(ChannelMessageRetentionSecondsInput.parse(2_592_000)).toBe(2_592_000);
		expect(refusal(ChannelMessageRetentionSecondsInput.safeParse(60))).toEqual([
			{message: ValidationErrorCodes.MESSAGE_RETENTION_INVALID_DURATION, path: ''},
		]);
	});

	it('is taken by the guild and channel PATCH bodies', () => {
		expect(GuildUpdateRequest.parse({message_retention_seconds: 604_800}).message_retention_seconds).toBe(604_800);
		expect(GuildUpdateRequest.parse({}).message_retention_seconds).toBeUndefined();
		const channel = ChannelUpdateRequest.parse({type: 0, message_retention_seconds: 0}) as {
			message_retention_seconds?: number | null;
		};
		expect(channel.message_retention_seconds).toBe(0);
		expect(ChannelUpdateRequest.safeParse({type: 0, message_retention_seconds: 7}).success).toBe(false);
	});
});
