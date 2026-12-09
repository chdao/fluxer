// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PERSONAL_PRESET_BANNER_CODES, PRESET_BANNER_CODES} from '@fluxer/constants/src/CosmeticsConstants';
import {
	CosmeticsCatalogueResponse,
	MemberCosmeticsUpdateRequest,
	MyGuildCosmeticsResponse,
	memberCosmeticsUpdateRequestFor,
	PresetBannerCodeType,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {GuildMemberResponse, MemberCosmeticsResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import {InstanceFeaturesSchema} from '@fluxer/schema/src/domains/instance/InstanceSchemas';
import {describe, expect, it} from 'vitest';

/** `packages/constants/fixtures/preset_banners/`, shared with the gateway and the client (README there). */
const FIXTURES = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../../../constants/fixtures/preset_banners',
);

function readFixture(name: string): unknown {
	return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

describe('preset banner requests', () => {
	it('update_request_takes_a_code_null_and_absence', () => {
		expect(MemberCosmeticsUpdateRequest.parse({preset: 'ocean'})).toEqual({preset: 'ocean'});
		expect(MemberCosmeticsUpdateRequest.parse({preset: null})).toEqual({preset: null});
		const absent = MemberCosmeticsUpdateRequest.parse({nameplate_id: null});
		expect('preset' in absent).toBe(false);
		for (const code of PRESET_BANNER_CODES) {
			expect(MemberCosmeticsUpdateRequest.parse({preset: code}).preset).toBe(code);
			expect(PresetBannerCodeType.parse(code)).toBe(code);
		}
		// The schema takes both keys; refusing a request that sets both is the service's (one of flag and preset).
		expect(MemberCosmeticsUpdateRequest.parse({flag: 'CA', preset: null})).toEqual({flag: 'CA', preset: null});
	});

	it('update_request_refuses_other_values_on_preset', () => {
		for (const preset of ['OCEAN', 'Ocean', 'nope', '', 'ocean ', 'CA', 1, true]) {
			const result = MemberCosmeticsUpdateRequest.safeParse({preset});
			expect(result.success, String(preset)).toBe(false);
			expect(result.error?.issues[0]?.path, String(preset)).toEqual(['preset']);
		}
	});
});

describe('personal preset banner requests', () => {
	it('the_code_type_takes_the_personal_codes', () => {
		for (const code of PERSONAL_PRESET_BANNER_CODES) expect(PresetBannerCodeType.parse(code)).toBe(code);
	});

	it('a_requester_owning_nothing_gets_the_non_code_answer_for_a_personal_code', () => {
		const schema = memberCosmeticsUpdateRequestFor([]);
		const personal = schema.safeParse({preset: 'spacecity'});
		const nonCode = schema.safeParse({preset: 'nopenope'});
		expect(personal.success).toBe(false);
		expect(nonCode.success).toBe(false);
		// Same issue, path and code: the answer reveals nothing about which text is a personal code.
		const strip = (issue: {code: string; path: Array<PropertyKey>}) => ({code: issue.code, path: issue.path});
		expect(personal.error!.issues.map(strip)).toEqual(nonCode.error!.issues.map(strip));
		expect(personal.error!.issues[0]!.message).toBe(nonCode.error!.issues[0]!.message);
		expect(personal.error!.issues[0]!.message).not.toContain('spacecity');
		for (const code of PRESET_BANNER_CODES) expect(schema.parse({preset: code}).preset).toBe(code);
		expect(schema.parse({preset: null})).toEqual({preset: null});
	});

	it('an_owner_may_name_their_code', () => {
		const schema = memberCosmeticsUpdateRequestFor(['spacecity']);
		expect(schema.parse({preset: 'spacecity'})).toEqual({preset: 'spacecity'});
		expect(schema.parse({preset: 'ocean', nameplate_id: null})).toEqual({preset: 'ocean', nameplate_id: null});
		expect(schema.safeParse({preset: 'nopenope'}).success).toBe(false);
		// One schema per owned set.
		expect(memberCosmeticsUpdateRequestFor(['spacecity'])).toBe(schema);
	});

	it('personal_presets_is_an_optional_list_of_codes', () => {
		const base = {nameplate_id: null, personal_nameplate_id: null, name_font_id: null, personal_displayed: true};
		expect('personal_presets' in MyGuildCosmeticsResponse.parse(base)).toBe(false);
		expect(MyGuildCosmeticsResponse.parse({...base, personal_presets: ['spacecity']}).personal_presets).toEqual([
			'spacecity',
		]);
		expect(MyGuildCosmeticsResponse.parse({...base, personal_presets: []}).personal_presets).toEqual([]);
		expect(MyGuildCosmeticsResponse.safeParse({...base, personal_presets: ['nopenope']}).success).toBe(false);
		const catalogue = {nameplates: [], fonts: [], limits: {max_guild_nameplates: 1, upload_max_bytes: 1}};
		expect('personal_presets' in CosmeticsCatalogueResponse.parse(catalogue)).toBe(false);
		expect(CosmeticsCatalogueResponse.parse({...catalogue, personal_presets: ['spacecity']}).personal_presets).toEqual([
			'spacecity',
		]);
	});
});

describe('preset banner responses', () => {
	it('the_response_has_preset_only_when_set', () => {
		const parsed = MemberCosmeticsResponse.parse({nameplate: null, name_font: null, preset: 'ocean'});
		expect(parsed.preset).toBe('ocean');
		const without = MemberCosmeticsResponse.parse({nameplate: null, name_font: null});
		expect('preset' in without).toBe(false);
		expect(MemberCosmeticsResponse.safeParse({nameplate: null, name_font: null, preset: null}).success).toBe(false);
		expect(MemberCosmeticsResponse.safeParse({nameplate: null, name_font: null, preset: 'OCEAN'}).success).toBe(false);
	});

	it('my_guild_cosmetics_has_optional_preset_and_preset_displayed', () => {
		const base = {nameplate_id: null, personal_nameplate_id: null, name_font_id: null, personal_displayed: true};
		const old = MyGuildCosmeticsResponse.parse(base);
		expect('preset' in old).toBe(false);
		expect('preset_displayed' in old).toBe(false);
		expect(MyGuildCosmeticsResponse.parse({...base, preset: null, preset_displayed: false})).toMatchObject({
			preset: null,
			preset_displayed: false,
		});
		expect(MyGuildCosmeticsResponse.safeParse({...base, preset: 'nope'}).success).toBe(false);
	});

	it('discovery_has_preset_banners', () => {
		// The fixture is the cosmetics part of discovery's features: each key parses with its schema.
		const features = readFixture('discovery_features.json') as Record<string, unknown>;
		const shape = InstanceFeaturesSchema.shape as Record<string, {parse(value: unknown): unknown}>;
		for (const [key, value] of Object.entries(features)) expect(shape[key]?.parse(value), key).toBe(value);
		expect(features.preset_banners).toBe(true);
		expect(InstanceFeaturesSchema.shape.preset_banners.parse(undefined)).toBeUndefined();
	});
});

describe('preset banner fixtures', () => {
	it('codes_json_is_the_list', () => {
		expect(readFixture('codes.json')).toEqual([...PRESET_BANNER_CODES]);
	});

	it('personal_codes_json_is_the_personal_list', () => {
		expect(readFixture('personal_codes.json')).toEqual([...PERSONAL_PRESET_BANNER_CODES]);
	});

	it('the_fixtures_parse_with_their_schemas', () => {
		const member = GuildMemberResponse.parse(readFixture('member_with_preset.json'));
		expect(member.cosmetics).toEqual({nameplate: null, name_font: null, preset: 'ocean'});
		const request = MemberCosmeticsUpdateRequest.parse(readFixture('wear_request.json'));
		expect(request.preset).toBe('ocean');
		expect(String(request.nameplate_id)).toBe('1420000000000000501');
		const worn = GuildMemberResponse.parse(readFixture('wear_response.json'));
		expect(worn.cosmetics?.preset).toBe('ocean');
		// The preset never replaces the banner: the fixture wears both.
		expect(worn.cosmetics?.nameplate?.id).toBe('1420000000000000501');
		expect('flag' in (worn.cosmetics ?? {})).toBe(false);
		const mine = MyGuildCosmeticsResponse.parse(readFixture('my_guild_cosmetics.json'));
		expect(mine).toMatchObject({flag: null, preset: 'ocean', preset_displayed: true});
		const ready = readFixture('ready_gateway_features.json') as {gateway_features: Array<string>};
		expect(ready.gateway_features.at(-1)).toBe('preset_banners');
		expect(fs.readdirSync(FIXTURES).sort()).toEqual(
			[
				'README.md',
				'codes.json',
				'discovery_features.json',
				'member_with_preset.json',
				'my_guild_cosmetics.json',
				'personal_codes.json',
				'ready_gateway_features.json',
				'wear_request.json',
				'wear_response.json',
			].sort(),
		);
	});
});
