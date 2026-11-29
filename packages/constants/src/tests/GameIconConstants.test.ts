// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	GAME_COVER_SOURCE_MAX_BYTES,
	GAME_COVER_SOURCE_SIZES,
	GAME_COVER_STORED_EDGE,
	GAME_COVER_VALIDATION_WAIT_MS,
	GAME_ICON_BUDGET_EMPTY_RETRY_MS,
	GAME_ICON_FAILED_BASE_MS,
	GAME_ICON_FAILED_MAX_MS,
	GAME_ICON_HASH_PATTERN,
	GAME_ICON_LOCK_TTL_S,
	GAME_ICON_LOOKUP_PER_MINUTE,
	GAME_ICON_LRU_MAX,
	GAME_ICON_LRU_TTL_MS,
	GAME_ICON_NONE_RECHECK_MS,
	GAME_ICON_OK_RECHECK_MS,
	GAME_ICON_RETIRED_KEEP_MS,
	GAME_ICON_SOURCE_MAX_BYTES,
	GAME_ICON_SOURCE_MAX_EDGE,
	GAME_ICON_SOURCE_MIN_EDGE,
	GAME_ICON_SOURCES,
	GAME_ICON_STATES,
	GAME_ICON_STEAM_REQUESTS_PER_DAY,
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE,
	GAME_ICON_STORED_MAX_EDGE,
	GAME_ICON_USER_FETCHES_PER_HOUR,
	GAME_ICON_VALIDATION_BUDGET_MS,
	STEAM_ALLOWED_HOSTS,
	STEAM_APP_ID_MAX,
	STEAM_APP_ID_MIN,
	STEAM_COMMUNITY_ICON_PATTERN,
	STEAM_IMAGE_FALLBACK_HOST,
	STEAM_IMAGE_HOST,
	STEAM_LIBRARY_CAPSULE_PATTERN,
	STEAM_LOOKUP_HOST,
	STEAM_LOOKUP_MAX_BYTES,
} from '@fluxer/constants/src/GameIconConstants';
import {LIMIT_KEY_METADATA, LIMIT_KEY_SCOPES, LIMIT_KEYS} from '@fluxer/constants/src/LimitConfigMetadata';
import {describe, expect, it} from 'vitest';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('game icon constants', () => {
	it('game_icon_constants_match_spec', () => {
		expect([...GAME_ICON_SOURCES]).toEqual(['steam']);
		expect([...GAME_ICON_STATES]).toEqual(['ok', 'none', 'failed', 'blocked']);
		expect(STEAM_APP_ID_MIN).toBe(1);
		expect(STEAM_APP_ID_MAX).toBe(4_294_967_295);
		expect(STEAM_LOOKUP_MAX_BYTES).toBe(65_536);
		expect(GAME_ICON_SOURCE_MAX_BYTES).toBe(65_536);
		expect(GAME_ICON_SOURCE_MIN_EDGE).toBe(16);
		expect(GAME_ICON_SOURCE_MAX_EDGE).toBe(256);
		expect(GAME_ICON_STORED_MAX_EDGE).toBe(64);
		expect(GAME_ICON_VALIDATION_BUDGET_MS).toBe(1_500);
		expect(GAME_COVER_VALIDATION_WAIT_MS).toBe(600);
		expect(GAME_COVER_VALIDATION_WAIT_MS).toBeLessThan(GAME_ICON_VALIDATION_BUDGET_MS);
		expect(GAME_ICON_LOCK_TTL_S).toBe(30);
		expect(GAME_ICON_OK_RECHECK_MS).toBe(30 * DAY);
		expect(GAME_ICON_NONE_RECHECK_MS).toBe(7 * DAY);
		expect(GAME_ICON_FAILED_BASE_MS).toBe(HOUR);
		expect(GAME_ICON_FAILED_MAX_MS).toBe(DAY);
		expect(GAME_ICON_RETIRED_KEEP_MS).toBe(7 * DAY);
		expect(GAME_ICON_BUDGET_EMPTY_RETRY_MS).toBe(10 * 60 * 1000);
		expect(GAME_ICON_LRU_MAX).toBe(10_000);
		expect(GAME_ICON_LRU_TTL_MS).toBe(10 * 60 * 1000);
		expect(GAME_ICON_USER_FETCHES_PER_HOUR).toBe(20);
		expect(GAME_ICON_STEAM_REQUESTS_PER_MINUTE).toBe(30);
		expect(GAME_ICON_STEAM_REQUESTS_PER_DAY).toBe(3_000);
		expect(GAME_ICON_LOOKUP_PER_MINUTE).toBe(30);
	});

	it('allowed_hosts_are_exactly_three_https_hosts', () => {
		expect(STEAM_LOOKUP_HOST).toBe('api.steampowered.com');
		expect(STEAM_IMAGE_HOST).toBe('shared.fastly.steamstatic.com');
		expect(STEAM_IMAGE_FALLBACK_HOST).toBe('cdn.akamai.steamstatic.com');
		expect([...STEAM_ALLOWED_HOSTS]).toEqual([STEAM_LOOKUP_HOST, STEAM_IMAGE_HOST, STEAM_IMAGE_FALLBACK_HOST]);
		expect(Object.isFrozen(STEAM_ALLOWED_HOSTS)).toBe(true);
		for (const host of STEAM_ALLOWED_HOSTS) {
			// A bare lowercase host name: no scheme, port, userinfo or path can ride along in a URL built from it.
			expect(host).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
		}
	});

	it('hash_patterns_are_exact_lowercase_hex', () => {
		expect(GAME_ICON_HASH_PATTERN.test('3f9c0a7d12e4b8a6')).toBe(true);
		for (const bad of ['3f9c0a7d12e4b8a', '3f9c0a7d12e4b8a60', '3F9C0A7D12E4B8A6', '3f9c0a7d12e4b8g6', '']) {
			expect(GAME_ICON_HASH_PATTERN.test(bad)).toBe(false);
		}
		expect(STEAM_COMMUNITY_ICON_PATTERN.test('a'.repeat(40))).toBe(true);
		for (const bad of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), `${'a'.repeat(39)}/`]) {
			expect(STEAM_COMMUNITY_ICON_PATTERN.test(bad)).toBe(false);
		}
	});

	it('cover_constants_match_the_contract', () => {
		expect(GAME_COVER_SOURCE_MAX_BYTES).toBe(512 * 1024);
		expect(GAME_COVER_STORED_EDGE).toBe(128);
		expect(GAME_COVER_SOURCE_SIZES.map(([w, h]) => `${w}x${h}`)).toEqual(['600x900', '300x450']);
		expect(Object.isFrozen(GAME_COVER_SOURCE_SIZES)).toBe(true);
		for (const good of [
			'library_600x900.jpg',
			`${'0a'.repeat(20)}/library_600x900.jpg`,
			'library_capsule.jpg',
			'6399de67cce3cecadce7900e03f6e09ff910a235/library_capsule.jpg',
		]) {
			expect(STEAM_LIBRARY_CAPSULE_PATTERN.test(good), good).toBe(true);
		}
		for (const bad of [
			'',
			'library_600x900_2x.jpg',
			'library_capsule_2x.jpg',
			'library_capsule.png',
			'x/library_capsule.jpg',
			'library_600x900.png',
			'library_600x900.jpg/',
			'/library_600x900.jpg',
			'../library_600x900.jpg',
			`${'A'.repeat(40)}/library_600x900.jpg`,
			`${'a'.repeat(39)}/library_600x900.jpg`,
			`${'a'.repeat(40)}/${'b'.repeat(40)}/library_600x900.jpg`,
			'library_600x900.jpg?x=1',
			'library_600x900.jpg\n',
			'library_600x900xjpg',
		]) {
			expect(STEAM_LIBRARY_CAPSULE_PATTERN.test(bad), JSON.stringify(bad)).toBe(false);
		}
	});
});

describe('game icon limit key', () => {
	it('limit_key_feature_game_icons_matches_spec', () => {
		expect(LIMIT_KEYS as ReadonlyArray<string>).toContain('feature_game_icons');
		const index = LIMIT_KEYS.indexOf('feature_game_icons');
		expect(LIMIT_KEYS[index - 1]).toBe('feature_early_access');
		expect(LIMIT_KEYS[index + 1]).toBe('feature_global_expressions');
		expect(LIMIT_KEY_SCOPES.feature_game_icons).toBe('user');
		const metadata = LIMIT_KEY_METADATA.feature_game_icons;
		expect(metadata).toEqual({
			key: 'feature_game_icons',
			label: 'Game Icons',
			description: 'Show the icon of the Steam game being played',
			category: 'features',
			scope: 'user',
			isToggle: true,
		});
	});
});
