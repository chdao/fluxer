// SPDX-License-Identifier: AGPL-3.0-or-later

import {DEFAULT_RESTRICTED_LIMITS, DEFAULT_STOCK_LIMITS} from '@fluxer/limits/src/LimitDefaults';
import {describe, expect, it} from 'vitest';

describe('game icon limit defaults', () => {
	it('feature_game_icons_defaults_to_1_stock_and_restricted', () => {
		expect(DEFAULT_STOCK_LIMITS.feature_game_icons).toBe(1);
		expect(DEFAULT_RESTRICTED_LIMITS.feature_game_icons).toBe(1);
	});
});
