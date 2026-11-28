// SPDX-License-Identifier: AGPL-3.0-or-later

import {RpcRequest} from '@fluxer/schema/src/domains/rpc/RpcSchemas';
import {
	AdminGameIconQuery,
	GameIconRef,
	OwnGameIconResponse,
	SteamAppIdParam,
} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import {
	normalizePresenceActivityStartedAt,
	PRESENCE_ACTIVITY_STARTED_AT_MAX_AGE_MS,
	PRESENCE_ACTIVITY_STARTED_AT_MAX_FUTURE_MS,
	PresenceActivitiesPayload,
	PresenceActivityResponse,
} from '@fluxer/schema/src/domains/user/PresenceActivitySchemas';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);

describe('PresenceActivitiesPayload', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('accepts one playing activity and drops unknown keys', () => {
		const parsed = PresenceActivitiesPayload.parse([
			{type: 0, name: 'Hades', started_at: NOW - 60_000, details: 'ignored'},
		]);
		expect(parsed).toEqual([{type: 0, name: 'Hades', started_at: NOW - 60_000}]);
	});

	it('accepts an empty list', () => {
		expect(PresenceActivitiesPayload.parse([])).toEqual([]);
	});

	it('makes started_at optional', () => {
		expect(PresenceActivitiesPayload.parse([{type: 0, name: 'Hades'}])).toEqual([{type: 0, name: 'Hades'}]);
		expect(PresenceActivitiesPayload.parse([{type: 0, name: 'Hades', started_at: null}])).toEqual([
			{type: 0, name: 'Hades', started_at: undefined},
		]);
	});

	it('normalises the name like a custom status text (trim, U+202E and form feed removed)', () => {
		const parsed = PresenceActivitiesPayload.parse([{type: 0, name: '  Ha\u202Edes\u000C ', started_at: NOW}]);
		expect(parsed[0]?.name).toBe('Hades');
	});

	it('limits the name to 128 characters after normalisation', () => {
		expect(PresenceActivitiesPayload.safeParse([{type: 0, name: 'a'.repeat(128)}]).success).toBe(true);
		expect(PresenceActivitiesPayload.safeParse([{type: 0, name: 'a'.repeat(129)}]).success).toBe(false);
		expect(PresenceActivitiesPayload.safeParse([{type: 0, name: ` ${'a'.repeat(128)}\u202E `}]).success).toBe(true);
		expect(PresenceActivitiesPayload.safeParse([{type: 0, name: '   '}]).success).toBe(false);
	});

	it('refuses more than one entry and other types', () => {
		expect(
			PresenceActivitiesPayload.safeParse([
				{type: 0, name: 'A'},
				{type: 0, name: 'B'},
			]).success,
		).toBe(false);
		expect(PresenceActivitiesPayload.safeParse([{type: 2, name: 'Song'}]).success).toBe(false);
	});

	it('clamps a start slightly in the future to now', () => {
		const parsed = PresenceActivitiesPayload.parse([{type: 0, name: 'Hades', started_at: NOW + 90_000}]);
		expect(parsed[0]?.started_at).toBe(NOW);
	});

	it('refuses garbage start times', () => {
		for (const startedAt of [
			NOW + PRESENCE_ACTIVITY_STARTED_AT_MAX_FUTURE_MS + 1,
			NOW - PRESENCE_ACTIVITY_STARTED_AT_MAX_AGE_MS - 1,
			-1,
			1.5,
			'2026-11-21T12:00:00Z',
		]) {
			expect(PresenceActivitiesPayload.safeParse([{type: 0, name: 'Hades', started_at: startedAt}]).success).toBe(
				false,
			);
		}
	});
});

describe('normalizePresenceActivityStartedAt', () => {
	it('keeps past starts, clamps near-future ones and refuses the rest', () => {
		expect(normalizePresenceActivityStartedAt(NOW - 1000, NOW)).toBe(NOW - 1000);
		expect(normalizePresenceActivityStartedAt(NOW + 1000, NOW)).toBe(NOW);
		expect(normalizePresenceActivityStartedAt(NOW + PRESENCE_ACTIVITY_STARTED_AT_MAX_FUTURE_MS + 1, NOW)).toBeNull();
		expect(normalizePresenceActivityStartedAt(NOW - PRESENCE_ACTIVITY_STARTED_AT_MAX_AGE_MS - 1, NOW)).toBeNull();
	});
});

describe('validate_activities RPC request', () => {
	it('parses as an RpcRequest', () => {
		const parsed = RpcRequest.safeParse({
			type: 'validate_activities',
			user_id: '123456789012345678',
			activities: [{type: 0, name: 'Hades'}],
		});
		expect(parsed.success).toBe(true);
	});
});

describe('steam_app_id', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('steam_app_id_accepts_1_and_u32_max', () => {
		for (const id of [1, 1145360, 4_294_967_295]) {
			expect(PresenceActivitiesPayload.parse([{type: 0, name: 'Hades', steam_app_id: id}])).toEqual([
				{type: 0, name: 'Hades', steam_app_id: id},
			]);
		}
	});

	it('bad_steam_app_id_drops_only_the_key', () => {
		// Spec 5.1: a malformed id (from any gateway) must not fail the validation and clear the activity.
		for (const id of [0, -1, 4_294_967_296, 1.5, '1145360', null, {}, Number.NaN]) {
			const parsed = PresenceActivitiesPayload.parse([{type: 0, name: 'Hades', started_at: NOW, steam_app_id: id}]);
			expect(parsed).toEqual([{type: 0, name: 'Hades', started_at: NOW}]);
			expect(parsed[0]).not.toHaveProperty('steam_app_id');
		}
	});

	it('a bad steam_app_id does not excuse a bad activity', () => {
		expect(PresenceActivitiesPayload.safeParse([{type: 0, name: '   ', steam_app_id: 0}]).success).toBe(false);
		expect(PresenceActivitiesPayload.safeParse([{type: 2, name: 'Hades', steam_app_id: 1145360}]).success).toBe(false);
	});

	it('payload_without_steam_app_id_parses_as_today', () => {
		const parsed = PresenceActivitiesPayload.parse([{type: 0, name: 'Hades', started_at: NOW - 60_000}]);
		expect(parsed).toEqual([{type: 0, name: 'Hades', started_at: NOW - 60_000}]);
		expect(parsed[0]).not.toHaveProperty('steam_app_id');
	});

	it('a client icon is not part of the payload', () => {
		const parsed = PresenceActivitiesPayload.parse([
			{type: 0, name: 'Hades', icon: {source: 'steam', hash: '3f9c0a7d12e4b8a6'}},
		]);
		expect(parsed).toEqual([{type: 0, name: 'Hades'}]);
	});

	it('the validate_activities RPC request carries steam_app_id', () => {
		const parsed = RpcRequest.safeParse({
			type: 'validate_activities',
			user_id: '123456789012345678',
			activities: [{type: 0, name: 'Hades', steam_app_id: 1145360}],
		});
		expect(parsed.success).toBe(true);
		expect(parsed.data?.type === 'validate_activities' && parsed.data.activities).toEqual([
			{type: 0, name: 'Hades', steam_app_id: 1145360},
		]);
	});

	it('the validate_activities RPC request keeps an activity whose steam_app_id is bad', () => {
		const parsed = RpcRequest.parse({
			type: 'validate_activities',
			user_id: '123456789012345678',
			activities: [{type: 0, name: 'Hades', steam_app_id: 2 ** 32}],
		});
		expect(parsed.type === 'validate_activities' && parsed.activities).toEqual([{type: 0, name: 'Hades'}]);
	});
});

describe('activity icon', () => {
	const HASH = '3f9c0a7d12e4b8a6';

	it('response_icon_is_steam_with_16_hex', () => {
		const ok = {type: 0, name: 'Hades', icon: {source: 'steam', hash: HASH}};
		expect(PresenceActivityResponse.parse(ok)).toEqual(ok);
		expect(PresenceActivityResponse.parse({type: 0, name: 'Hades'})).toEqual({type: 0, name: 'Hades'});
		for (const icon of [
			{source: 'steam', hash: HASH.slice(0, 15)},
			{source: 'steam', hash: `${HASH}0`},
			{source: 'steam', hash: HASH.toUpperCase()},
			{source: 'epic', hash: HASH},
			{hash: HASH},
			HASH,
		]) {
			expect(PresenceActivityResponse.safeParse({type: 0, name: 'Hades', icon}).success).toBe(false);
			expect(GameIconRef.safeParse(icon).success).toBe(false);
		}
	});

	it('the response never declares steam_app_id', () => {
		expect(PresenceActivityResponse.parse({type: 0, name: 'Hades', steam_app_id: 1145360})).toEqual({
			type: 0,
			name: 'Hades',
		});
	});

	it('own lookup answers an icon or null', () => {
		expect(OwnGameIconResponse.parse({icon: null})).toEqual({icon: null});
		expect(OwnGameIconResponse.parse({icon: {source: 'steam', hash: HASH}})).toEqual({
			icon: {source: 'steam', hash: HASH},
		});
		expect(OwnGameIconResponse.safeParse({}).success).toBe(false);
	});

	it('the app id path parameter is a u32 above 0', () => {
		expect(SteamAppIdParam.parse({app_id: '1145360'})).toEqual({app_id: 1145360});
		expect(SteamAppIdParam.parse({app_id: '4294967295'})).toEqual({app_id: 4_294_967_295});
		for (const id of [
			'0',
			'-1',
			'4294967296',
			'1.5',
			'abc',
			'',
			'0x10',
			'1e3',
			'+5',
			' 42 ',
			'42 ',
			'001145360',
			'00',
			'99999999999',
		]) {
			expect(SteamAppIdParam.safeParse({app_id: id}).success).toBe(false);
		}
	});

	it('the admin list defaults to steam and a page of 1000, and takes an optional state and cursor', () => {
		expect(AdminGameIconQuery.parse({})).toEqual({source: 'steam', limit: 1000});
		expect(AdminGameIconQuery.parse({state: 'blocked'})).toEqual({source: 'steam', state: 'blocked', limit: 1000});
		expect(AdminGameIconQuery.parse({limit: '5000', after: '1145360'})).toEqual({
			source: 'steam',
			limit: 5000,
			after: 1145360,
		});
		expect(AdminGameIconQuery.safeParse({state: 'gone'}).success).toBe(false);
		expect(AdminGameIconQuery.safeParse({source: 'epic'}).success).toBe(false);
		for (const limit of ['0', '5001', '1.5', 'x']) expect(AdminGameIconQuery.safeParse({limit}).success).toBe(false);
		for (const after of ['0', '-1', '01', 'x']) expect(AdminGameIconQuery.safeParse({after}).success).toBe(false);
	});
});
