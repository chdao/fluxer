// SPDX-License-Identifier: AGPL-3.0-or-later

import {DEFAULT_RESTRICTED_LIMITS, DEFAULT_STOCK_LIMITS} from '@fluxer/limits/src/LimitDefaults';
import {describe, expect, it} from 'vitest';

describe('cosmetics limit defaults', () => {
	it('limit_defaults_match_spec', () => {
		for (const limits of [DEFAULT_STOCK_LIMITS, DEFAULT_RESTRICTED_LIMITS]) {
			expect(limits.max_guild_nameplates).toBe(20);
			expect(limits.nameplate_upload_max_size).toBe(4_194_304);
			expect(limits.feature_member_cosmetics).toBe(1);
			expect(limits.member_cosmetics_everywhere_per_minute).toBe(3);
			expect(limits.member_cosmetics_saves_per_minute).toBe(10);
		}
	});
});
