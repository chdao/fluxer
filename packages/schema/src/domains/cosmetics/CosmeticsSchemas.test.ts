// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	CosmeticsEverywhereResponse,
	MemberCosmeticsResetRequest,
	MemberCosmeticsUpdateRequest,
	MyGuildCosmeticsResponse,
	PersonalNameplateListResponse,
	PersonalNameplateResponse,
	PersonalNameplateSlotParam,
	PersonalNameplateUploadRequest,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import {GuildMemberResponse, MemberCosmeticsResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import {GuildUpdateRequest} from '@fluxer/schema/src/domains/guild/GuildRequestSchemas';
import {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {describe, expect, it} from 'vitest';

/** `packages/constants/fixtures/personal_nameplates/`, shared with the gateway, media proxy and client (README there). */
const FIXTURES = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../../../constants/fixtures/personal_nameplates',
);

function readFixture(name: string): unknown {
	return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

describe('personal nameplate slot param', () => {
	it('slot_param_accepts_0_to_9', () => {
		for (let slot = 0; slot <= 9; slot++) {
			expect(PersonalNameplateSlotParam.parse({slot: String(slot)})).toEqual({slot});
		}
	});

	it('slot_param_refuses_10_negative_float_text', () => {
		for (const slot of ['10', '99', '-1', '1.5', '01', ' 1', 'abc', '', '1e0', 10, -1, 1.5]) {
			expect(PersonalNameplateSlotParam.safeParse({slot}).success, String(slot)).toBe(false);
		}
	});
});

describe('personal nameplate requests', () => {
	it('upload_request_takes_an_image', () => {
		// A data URI or bare base64, as for a community banner: the data URI prefix is stripped.
		expect(PersonalNameplateUploadRequest.parse({image: 'data:image/png;base64,iVBORw0KGgo='})).toEqual({
			image: 'iVBORw0KGgo=',
		});
		expect(PersonalNameplateUploadRequest.parse({image: 'iVBORw0KGgo='})).toEqual({image: 'iVBORw0KGgo='});
		expect(PersonalNameplateUploadRequest.safeParse({}).success).toBe(false);
		expect(PersonalNameplateUploadRequest.safeParse({image: 5}).success).toBe(false);
	});

	it('update_request_accepts_personal_id_null_and_absent', () => {
		expect(MemberCosmeticsUpdateRequest.parse({personal_nameplate_id: '1445000000000000001'})).toEqual({
			personal_nameplate_id: 1445000000000000001n,
		});
		expect(MemberCosmeticsUpdateRequest.parse({personal_nameplate_id: null})).toEqual({personal_nameplate_id: null});
		const absent = MemberCosmeticsUpdateRequest.parse({nameplate_id: null});
		expect(absent).toEqual({nameplate_id: null});
		expect('personal_nameplate_id' in absent).toBe(false);
		expect(MemberCosmeticsUpdateRequest.safeParse({personal_nameplate_id: 'nope'}).success).toBe(false);
	});

	it('reset_request_accepts_personal_nameplate', () => {
		expect(MemberCosmeticsResetRequest.parse({personal_nameplate: true})).toEqual({personal_nameplate: true});
		expect(MemberCosmeticsResetRequest.parse({nameplate: true, personal_nameplate: true})).toEqual({
			nameplate: true,
			personal_nameplate: true,
		});
		expect(MemberCosmeticsResetRequest.parse({})).toEqual({});
		expect(MemberCosmeticsResetRequest.safeParse({personal_nameplate: 'yes'}).success).toBe(false);
	});

	it('guild_update_nameplate_flags_is_a_non_negative_int', () => {
		for (const flags of [0, 1, 2, 3, 2_147_483_647]) {
			expect(GuildUpdateRequest.parse({nameplate_flags: flags}).nameplate_flags).toBe(flags);
		}
		expect(GuildUpdateRequest.parse({}).nameplate_flags).toBeUndefined();
		for (const flags of [-1, 1.5, '1', null, 2_147_483_648]) {
			expect(GuildUpdateRequest.safeParse({nameplate_flags: flags}).success, String(flags)).toBe(false);
		}
	});
});

describe('personal nameplate responses', () => {
	it('member_cosmetics_personal_is_true_or_absent', () => {
		const nameplate = {id: '1445000000000000001', asset: 'a_5d41402a'};
		expect(
			MemberCosmeticsResponse.parse({nameplate: {...nameplate, personal: true}, name_font: null}).nameplate,
		).toEqual({...nameplate, personal: true});
		const community = MemberCosmeticsResponse.parse({nameplate, name_font: null}).nameplate;
		expect(community).toEqual(nameplate);
		expect(community && 'personal' in community).toBe(false);
		expect(
			MemberCosmeticsResponse.safeParse({nameplate: {...nameplate, personal: false}, name_font: null}).success,
		).toBe(false);
	});

	it('everywhere_answer_has_hidden_count', () => {
		expect(CosmeticsEverywhereResponse.parse({guild_count: 3, skipped_count: 0, hidden_count: 1})).toEqual({
			guild_count: 3,
			skipped_count: 0,
			hidden_count: 1,
		});
		expect(CosmeticsEverywhereResponse.safeParse({guild_count: 3, skipped_count: 0, hidden_count: -1}).success).toBe(
			false,
		);
	});

	it('personal_nameplate_response_has_the_spec_fields', () => {
		expect(Object.keys(PersonalNameplateResponse.shape).sort()).toEqual(
			['animated', 'asset', 'id', 'slot', 'worn_in_count'].sort(),
		);
		expect(Object.keys(MyGuildCosmeticsResponse.shape).sort()).toEqual(
			[
				'flag',
				'flag_displayed',
				'name_font_id',
				'nameplate_id',
				'personal_displayed',
				'personal_nameplate_id',
				'personal_presets',
				'preset',
				'preset_displayed',
			].sort(),
		);
	});

	it('guild_response_nameplate_flags_is_optional', () => {
		const guild = readFixture('guild_with_nameplate_flags.json') as Record<string, unknown>;
		const {nameplate_flags: _flags, ...withoutFlags} = guild;
		expect(GuildResponse.parse(withoutFlags).nameplate_flags).toBeUndefined();
		expect(GuildResponse.safeParse({...guild, nameplate_flags: -1}).success).toBe(false);
	});
});

describe('personal nameplate fixtures', () => {
	it('fixtures_parse_with_the_schemas', () => {
		const member = GuildMemberResponse.parse(readFixture('member_with_personal.json'));
		expect(member.cosmetics?.nameplate?.personal).toBe(true);

		const guild = GuildResponse.parse(readFixture('guild_with_nameplate_flags.json'));
		// Bits 0 (HIDE_PERSONAL_NAMEPLATES), 1 (reserved for #1494) and an unknown bit 4: every bit must survive.
		expect(guild.nameplate_flags).toBe(0b10011);

		const mine = PersonalNameplateListResponse.parse(readFixture('my_nameplates.json'));
		expect(mine.nameplates.map((entry) => entry.slot)).toEqual([0, 1]);

		const cosmetics = MyGuildCosmeticsResponse.parse(readFixture('my_guild_cosmetics.json'));
		expect(cosmetics.personal_nameplate_id).toBe(member.cosmetics?.nameplate?.id);

		expect(CosmeticsEverywhereResponse.parse(readFixture('everywhere_answer.json')).hidden_count).toBe(1);

		// Each JSON file is parsed above and no other file is in the directory.
		expect(fs.readdirSync(FIXTURES).sort()).toEqual(
			[
				'README.md',
				'everywhere_answer.json',
				'guild_with_nameplate_flags.json',
				'member_with_personal.json',
				'my_guild_cosmetics.json',
				'my_nameplates.json',
				'storage_key.txt',
			].sort(),
		);
	});

	it('storage_key_is_a_nameplate_key_of_the_member_fixture', () => {
		const key = fs.readFileSync(path.join(FIXTURES, 'storage_key.txt'), 'utf8').trimEnd();
		expect(key).toMatch(/^nameplates\/[1-9][0-9]{0,19}\/[0-9a-f]{8}$/);
		const member = GuildMemberResponse.parse(readFixture('member_with_personal.json'));
		const nameplate = member.cosmetics?.nameplate;
		expect(key).toBe(`nameplates/${nameplate?.id}/${nameplate?.asset.replace(/^a_/, '')}`);
	});
});
