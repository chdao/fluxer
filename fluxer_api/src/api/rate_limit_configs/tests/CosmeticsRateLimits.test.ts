// SPDX-License-Identifier: AGPL-3.0-or-later

import {EXPLICIT_IMAGERY_BLOCKED_KINDS} from '@app/api/infrastructure/ImageUploadValidation';
import {GuildRateLimitConfigs} from '@app/api/rate_limit_configs/GuildRateLimitConfig';
import {ms} from 'itty-time';
import {describe, expect, it} from 'vitest';

describe('cosmetics rate limits', () => {
	it('rate_limit_configs_match_spec', () => {
		expect(GuildRateLimitConfigs.NAMEPLATE_UPLOAD.config).toEqual({limit: 10, windowMs: ms('600 seconds')});
		expect(GuildRateLimitConfigs.NAMEPLATE_UPLOAD.bucket).toContain('::guild_id');
		// Backstops only: the limits a user meets are the instance limits read by CosmeticsService.
		expect(GuildRateLimitConfigs.MEMBER_COSMETICS_UPDATE.config).toEqual({limit: 60, windowMs: ms('60 seconds')});
		expect(GuildRateLimitConfigs.MEMBER_COSMETICS_EVERYWHERE.config).toEqual({
			limit: 60,
			windowMs: ms('60 seconds'),
		});
	});

	it('personal_rate_limits_match_spec', () => {
		expect(GuildRateLimitConfigs.PERSONAL_NAMEPLATE_UPLOAD).toEqual({
			bucket: 'user:personal_nameplate:upload',
			config: {limit: 5, windowMs: ms('600 seconds')},
		});
		expect(GuildRateLimitConfigs.PERSONAL_NAMEPLATE_DELETE).toEqual({
			bucket: 'user:personal_nameplate:delete',
			config: {limit: 10, windowMs: ms('600 seconds')},
		});
		expect(GuildRateLimitConfigs.PERSONAL_NAMEPLATE_LIST).toEqual({
			bucket: 'user:personal_nameplate:list',
			config: {limit: 30, windowMs: ms('10 seconds')},
		});
		expect(GuildRateLimitConfigs.MY_GUILD_COSMETICS_GET).toEqual({
			bucket: 'guild:member_cosmetics:get',
			config: {limit: 30, windowMs: ms('10 seconds')},
		});
	});

	it('cosmetics_buckets_are_distinct', () => {
		const buckets = Object.values(GuildRateLimitConfigs).map((entry) => entry.bucket);
		expect(new Set(buckets).size).toBe(buckets.length);
	});
});

describe('nameplate uploads', () => {
	it('nameplate_kind_is_explicit_imagery_blocked', () => {
		expect(EXPLICIT_IMAGERY_BLOCKED_KINDS.has('nameplate')).toBe(true);
	});
});
