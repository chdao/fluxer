// SPDX-License-Identifier: AGPL-3.0-or-later

import {RpcRequest} from '@fluxer/schema/src/domains/rpc/RpcSchemas';
import {
	normalizePresenceActivityStartedAt,
	PRESENCE_ACTIVITY_STARTED_AT_MAX_AGE_MS,
	PRESENCE_ACTIVITY_STARTED_AT_MAX_FUTURE_MS,
	PresenceActivitiesPayload,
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
