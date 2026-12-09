// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ALL_PRESET_BANNER_CODES} from '@fluxer/constants/src/CosmeticsConstants';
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

describe('preset banners in the OpenAPI documents', () => {
	const api = load('fluxer_api/src/api/openapi/openapi.json').components.schemas;
	const admin = load('fluxer_admin/openapi-admin.json');

	test('the_openapi_document_has_the_preset_fields', () => {
		const preset = api.MemberCosmeticsUpdateRequest?.properties?.preset;
		expect(JSON.stringify(preset)).toContain('#/components/schemas/PresetBannerCodeType');
		// The shared codes, then the personal ones (spacecity).
		expect(enumOf(api.PresetBannerCodeType!)).toEqual([...ALL_PRESET_BANNER_CODES]);

		expect(Object.keys(api.MemberCosmeticsResponse?.properties ?? {})).toContain('preset');
		expect(Object.keys(api.MyGuildCosmeticsResponse?.properties ?? {})).toEqual(
			expect.arrayContaining(['preset', 'preset_displayed', 'personal_presets']),
		);
		for (const name of ['MyGuildCosmeticsResponse', 'CosmeticsCatalogueResponse']) {
			const list = api[name]?.properties?.personal_presets;
			expect(JSON.stringify(list?.items), name).toContain('#/components/schemas/PresetBannerCodeType');
		}
		expect(Object.keys(api.InstanceFeaturesSchema?.properties ?? {})).toContain('preset_banners');
	});

	test('the_reset_request_gains_no_preset_field', () => {
		expect(Object.keys(api.MemberCosmeticsResetRequest?.properties ?? {})).not.toContain('preset');
	});

	test('the_admin_document_knows_the_limit_key', () => {
		expect(JSON.stringify(admin).includes('"feature_preset_banners"')).toBe(true);
	});
});
