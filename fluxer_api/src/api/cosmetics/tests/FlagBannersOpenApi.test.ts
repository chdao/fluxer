// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FLAG_BANNER_ALL_CODES} from '@fluxer/constants/src/CosmeticsConstants';
import {describe, expect, test} from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

interface Schema {
	properties?: Record<string, Schema & {enum?: Array<unknown>; anyOf?: Array<Schema & {enum?: Array<unknown>}>}>;
	enum?: Array<unknown>;
	items?: Schema;
}

function load(relative: string): {components: {schemas: Record<string, Schema>}} {
	return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8'));
}

/** Every enum reachable from a property (through anyOf, for a nullable one). */
function enumOf(property: Schema & {anyOf?: Array<Schema>}): Array<unknown> {
	return [...(property.enum ?? []), ...(property.anyOf ?? []).flatMap((entry) => entry.enum ?? [])];
}

describe('flag banners in the OpenAPI documents', () => {
	const api = load('fluxer_api/src/api/openapi/openapi.json').components.schemas;
	const admin = load('fluxer_admin/openapi-admin.json').components.schemas;

	test('the_wear_request_flag_is_the_code_list', () => {
		const flag = api.MemberCosmeticsUpdateRequest?.properties?.flag;
		expect(JSON.stringify(flag)).toContain('#/components/schemas/FlagBannerCodeType');
		const codes = enumOf(api.FlagBannerCodeType!);
		expect(codes).toEqual([...FLAG_BANNER_ALL_CODES]);
		expect(codes).toContain('CA-QC');
		expect(codes).toContain('US-MD');
	});

	test('payloads_and_answers_name_the_flag', () => {
		expect(Object.keys(api.MemberCosmeticsResponse?.properties ?? {})).toContain('flag');
		expect(Object.keys(api.MemberCosmeticsResetRequest?.properties ?? {})).toContain('flag');
		expect(Object.keys(api.MyGuildCosmeticsResponse?.properties ?? {})).toEqual(
			expect.arrayContaining(['flag', 'flag_displayed']),
		);
		const discovery = JSON.stringify(api);
		expect(discovery).toContain('"flag_banners"');
	});

	test('the_admin_clear_field_lists_flag_banner', () => {
		expect(JSON.stringify(admin.AdminUserClearFieldsRequest)).toContain('"flag_banner"');
	});
});
