// SPDX-License-Identifier: AGPL-3.0-or-later

import {UserRateLimitConfigs} from '@app/api/rate_limit_configs/UserRateLimitConfig';
import {GAME_ICON_LOOKUP_PER_MINUTE} from '@fluxer/constants/src/GameIconConstants';
import {ms} from 'itty-time';
import {describe, expect, it} from 'vitest';

describe('game icon rate limits', () => {
	it('game_icon_lookup_rate_limit_is_30_per_minute', () => {
		expect(UserRateLimitConfigs.GAME_ICON_LOOKUP.bucket).toBe('user:game_icon_lookup');
		expect(UserRateLimitConfigs.GAME_ICON_LOOKUP.config).toEqual({limit: 30, windowMs: ms('1 minute')});
		expect(UserRateLimitConfigs.GAME_ICON_LOOKUP.config.limit).toBe(GAME_ICON_LOOKUP_PER_MINUTE);
	});

	it('game_icon_lookup_bucket_is_distinct', () => {
		const buckets = Object.values(UserRateLimitConfigs).map((entry) => entry.bucket);
		expect(new Set(buckets).size).toBe(buckets.length);
	});
});
