// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FLAG_BANNER_ALL_CODES} from '@fluxer/constants/src/CosmeticsConstants';
import {
	MemberCosmeticsResetRequest,
	MemberCosmeticsUpdateRequest,
	MyGuildCosmeticsResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {GuildMemberResponse, MemberCosmeticsResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import {GuildUpdateRequest} from '@fluxer/schema/src/domains/guild/GuildRequestSchemas';
import {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {InstanceFeaturesSchema} from '@fluxer/schema/src/domains/instance/InstanceSchemas';
import {describe, expect, it} from 'vitest';

/** `packages/constants/fixtures/flag_banners/`, shared with the gateway and the client (README there). */
const FIXTURES = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../../../constants/fixtures/flag_banners',
);

function readFixture(name: string): unknown {
	return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

describe('flag banner requests', () => {
	it('update_request_accepts_flag_null_and_absent', () => {
		expect(MemberCosmeticsUpdateRequest.parse({flag: 'CA'})).toEqual({flag: 'CA'});
		expect(MemberCosmeticsUpdateRequest.parse({flag: null})).toEqual({flag: null});
		const absent = MemberCosmeticsUpdateRequest.parse({nameplate_id: null});
		expect('flag' in absent).toBe(false);
		for (const code of FLAG_BANNER_ALL_CODES) expect(MemberCosmeticsUpdateRequest.parse({flag: code}).flag).toBe(code);
	});

	it('update_request_accepts_the_subdivisions', () => {
		expect(MemberCosmeticsUpdateRequest.parse({flag: 'CA-QC'})).toEqual({flag: 'CA-QC'});
		expect(MemberCosmeticsUpdateRequest.parse({flag: 'US-MD'})).toEqual({flag: 'US-MD'});
	});

	it('update_request_refuses_unknown_lower_case_and_other_shapes', () => {
		for (const flag of [
			'ca',
			'Ca',
			'CAN',
			'C',
			'',
			'XK',
			'UK',
			'ZZ',
			'CA-XX',
			'ca-qc',
			'CA_QC',
			'CAQC',
			'CA-QCQC',
			'US-NY',
			5,
			true,
		]) {
			const result = MemberCosmeticsUpdateRequest.safeParse({flag});
			expect(result.success, String(flag)).toBe(false);
			expect(result.error?.issues[0]?.path, String(flag)).toEqual(['flag']);
		}
	});

	it('reset_request_accepts_flag', () => {
		expect(MemberCosmeticsResetRequest.parse({flag: true})).toEqual({flag: true});
		expect(MemberCosmeticsResetRequest.safeParse({flag: false}).success).toBe(false);
	});
});

describe('nameplate_flags_mask', () => {
	it('mask_is_a_subset_of_1_2_4_8_16', () => {
		// 8 (HIDE_OTHER_TAGS) joined the settable bits with community tags (charles/fluxer-native#1530), 2 and 16 with
		// charles/fluxer-native#1541.
		for (const mask of [1, 2, 4, 5, 8, 9, 12, 13, 16, 31]) {
			expect(GuildUpdateRequest.parse({nameplate_flags: 0, nameplate_flags_mask: mask}).nameplate_flags_mask).toBe(
				mask,
			);
		}
		expect(GuildUpdateRequest.parse({nameplate_flags: 1}).nameplate_flags_mask).toBeUndefined();
		for (const mask of [0, 32, 48, -1, 1.5, '4', null]) {
			const result = GuildUpdateRequest.safeParse({nameplate_flags: 0, nameplate_flags_mask: mask});
			expect(result.success, String(mask)).toBe(false);
			expect(result.error?.issues[0]?.path, String(mask)).toEqual(['nameplate_flags_mask']);
		}
	});
});

describe('flag banner responses', () => {
	it('member_cosmetics_flag_is_a_code_or_absent', () => {
		const parsed = MemberCosmeticsResponse.parse({nameplate: null, name_font: null, flag: 'CA-QC'});
		expect(parsed.flag).toBe('CA-QC');
		const without = MemberCosmeticsResponse.parse({nameplate: null, name_font: null});
		expect('flag' in without).toBe(false);
		expect(MemberCosmeticsResponse.safeParse({nameplate: null, name_font: null, flag: null}).success).toBe(false);
		expect(MemberCosmeticsResponse.safeParse({nameplate: null, name_font: null, flag: 'ca'}).success).toBe(false);
	});

	it('discovery_has_flag_banners', () => {
		// The fixture is the cosmetics part of discovery's features: each key parses with its schema.
		const features = readFixture('discovery_features.json') as Record<string, unknown>;
		const shape = InstanceFeaturesSchema.shape as Record<string, {parse(value: unknown): unknown}>;
		for (const [key, value] of Object.entries(features)) expect(shape[key]?.parse(value), key).toBe(value);
		expect(features.flag_banners).toBe(true);
		expect(InstanceFeaturesSchema.shape.flag_banners.parse(undefined)).toBeUndefined();
	});
});

describe('flag banner fixtures', () => {
	it('fixtures_parse_with_the_schemas', () => {
		const member = GuildMemberResponse.parse(readFixture('member_with_flag.json'));
		expect(member.cosmetics?.flag).toBe('CA');
		// The flag never replaces the banner: the fixture wears both.
		expect(member.cosmetics?.nameplate?.id).toBe('1420000000000000501');
		expect(GuildMemberResponse.parse(readFixture('member_with_subdivision_flag.json')).cosmetics?.flag).toBe('CA-QC');
		expect(GuildResponse.parse(readFixture('guild_with_nameplate_flags_4.json')).nameplate_flags).toBe(4);
		expect(GuildResponse.parse(readFixture('guild_with_nameplate_flags_5.json')).nameplate_flags).toBe(5);
		expect(GuildUpdateRequest.parse({nameplate_flags: 5}).nameplate_flags).toBe(5);
		for (const name of ['patch_both_request.json', 'patch_hide_flags_request.json', 'patch_legacy_request.json']) {
			const request = readFixture(name) as Record<string, unknown>;
			expect(GuildUpdateRequest.parse(request), name).toMatchObject(request);
		}
		expect(MemberCosmeticsUpdateRequest.parse(readFixture('wear_request.json')).flag).toBe('CA');
		expect(GuildMemberResponse.parse(readFixture('wear_response.json')).cosmetics?.flag).toBe('CA');
		const mine = MyGuildCosmeticsResponse.parse(readFixture('my_guild_cosmetics.json'));
		expect(mine).toMatchObject({flag: 'CA', flag_displayed: true});
		const ready = readFixture('ready_gateway_features.json') as {gateway_features: Array<string>};
		expect(ready.gateway_features).toContain('flag_banners');
		expect(fs.readdirSync(FIXTURES).sort()).toEqual(
			[
				'README.md',
				'discovery_features.json',
				'guild_with_nameplate_flags_4.json',
				'guild_with_nameplate_flags_5.json',
				'member_with_flag.json',
				'member_with_subdivision_flag.json',
				'my_guild_cosmetics.json',
				'patch_both_request.json',
				'patch_hide_flags_request.json',
				'patch_legacy_request.json',
				'ready_gateway_features.json',
				'wear_request.json',
				'wear_response.json',
			].sort(),
		);
	});
});
