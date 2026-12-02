// SPDX-License-Identifier: AGPL-3.0-or-later

import {mapCosmeticsDefault} from '@app/api/worker/utils/HarvestDataMappers';
import {describe, expect, test} from 'vitest';

describe('harvested name style default (charles/fluxer-native#1541)', () => {
	test('exports_the_standing_choice_with_ids_as_strings', () => {
		expect(
			mapCosmeticsDefault({
				user_id: 1n,
				nameplate_id: 1420000000000000601n,
				nameplate_source_guild_id: 1541000000000000001n,
				name_font_id: null,
				personal_slot: 0,
				flag: 'CA-QC',
				updated_at: new Date('2026-12-02T10:00:00Z'),
			}),
		).toEqual({
			nameplate_id: '1420000000000000601',
			nameplate_source_guild_id: '1541000000000000001',
			name_font_id: null,
			personal_nameplate_slot: 0,
			flag: 'CA-QC',
			updated_at: '2026-12-02T10:00:00.000Z',
		});
	});

	test('exports_null_without_a_choice', () => {
		expect(mapCosmeticsDefault(null)).toBeNull();
	});
});
