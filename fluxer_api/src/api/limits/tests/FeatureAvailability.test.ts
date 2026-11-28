// SPDX-License-Identifier: AGPL-3.0-or-later

import {memberCosmeticsAvailable} from '@app/api/cosmetics/MemberCosmeticsView';
import {gameIconsAvailable} from '@app/api/game_icons/GameIconAvailability';
import {featureAvailableToSomeone, featureMayBeOff} from '@app/api/limits/FeatureAvailability';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {describe, expect, it} from 'vitest';

function snapshot(rules: LimitConfigSnapshot['rules']): LimitConfigSnapshot {
	return {traitDefinitions: ['premium', 'staff'], rules};
}

/** The cases of `MemberCosmeticsDiscovery.test.ts`, as snapshots for any one feature key. */
function availabilityCases(key: 'feature_member_cosmetics' | 'feature_game_icons') {
	return [
		{name: 'defaults', snapshot: snapshot([]), available: true},
		{name: 'no snapshot', snapshot: null, available: true},
		{name: 'off for everyone', snapshot: snapshot([{id: 'off', limits: {[key]: 0}}]), available: false},
		{
			name: 'off for everyone and for premium users',
			snapshot: snapshot([
				{id: 'off', limits: {[key]: 0}},
				{id: 'premium', filters: {traits: ['premium']}, limits: {[key]: 0}},
			]),
			available: false,
		},
		{
			name: 'off for everyone but premium users',
			snapshot: snapshot([
				{id: 'off', limits: {[key]: 0}},
				{id: 'premium', filters: {traits: ['premium']}, limits: {[key]: 1}},
			]),
			available: true,
		},
		{
			name: 'off for premium users only',
			snapshot: snapshot([{id: 'premium', filters: {traits: ['premium']}, limits: {[key]: 0}}]),
			available: true,
		},
	];
}

describe('featureAvailableToSomeone', () => {
	it('feature_availability_matches_cosmetics_behaviour', () => {
		for (const testCase of availabilityCases('feature_member_cosmetics')) {
			expect(featureAvailableToSomeone('feature_member_cosmetics', testCase.snapshot), testCase.name).toBe(
				testCase.available,
			);
			expect(memberCosmeticsAvailable(testCase.snapshot), testCase.name).toBe(testCase.available);
		}
	});

	it('game_icons_availability_follows_its_own_key', () => {
		for (const testCase of availabilityCases('feature_game_icons')) {
			expect(gameIconsAvailable(testCase.snapshot), testCase.name).toBe(testCase.available);
			expect(featureAvailableToSomeone('feature_game_icons', testCase.snapshot), testCase.name).toBe(
				testCase.available,
			);
		}
	});

	it('one key turned off leaves the other available', () => {
		const iconsOff = snapshot([{id: 'off', limits: {feature_game_icons: 0}}]);
		expect(gameIconsAvailable(iconsOff)).toBe(false);
		expect(memberCosmeticsAvailable(iconsOff)).toBe(true);
		const cosmeticsOff = snapshot([{id: 'off', limits: {feature_member_cosmetics: 0}}]);
		expect(gameIconsAvailable(cosmeticsOff)).toBe(true);
		expect(memberCosmeticsAvailable(cosmeticsOff)).toBe(false);
	});

	it('feature_may_be_off_only_when_a_rule_sets_the_key_below_1', () => {
		expect(featureMayBeOff('feature_game_icons', null)).toBe(false);
		expect(featureMayBeOff('feature_game_icons', snapshot([]))).toBe(false);
		expect(featureMayBeOff('feature_game_icons', snapshot([{id: 'on', limits: {feature_game_icons: 1}}]))).toBe(false);
		expect(featureMayBeOff('feature_game_icons', snapshot([{id: 'off', limits: {feature_member_cosmetics: 0}}]))).toBe(
			false,
		);
		expect(
			featureMayBeOff(
				'feature_game_icons',
				snapshot([{id: 'premium', filters: {traits: ['premium']}, limits: {feature_game_icons: 0}}]),
			),
		).toBe(true);
	});
});
