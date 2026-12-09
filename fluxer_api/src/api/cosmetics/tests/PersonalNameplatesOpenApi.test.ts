// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, test} from 'vitest';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');

interface OpenApiParameter {
	name: string;
	in: string;
}

interface OpenApiSchema {
	properties?: Record<string, unknown>;
	[key: string]: unknown;
}

interface OpenApiDocument {
	paths: Record<string, Record<string, {parameters?: Array<OpenApiParameter>}>>;
	components: {schemas: Record<string, OpenApiSchema>};
}

function load(relative: string): OpenApiDocument {
	return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8')) as OpenApiDocument;
}

// The generator writes the public routes to the API's document and the /admin routes to the admin panel's.
const PUBLIC_DOCUMENT = 'fluxer_api/src/api/openapi/openapi.json';
const ADMIN_DOCUMENT = 'fluxer_admin/openapi-admin.json';

// The five new routes (personal banners spec 5.7, Amended: slots, not ids, in the paths) and the four changed ones.
const PERSONAL_ROUTES: ReadonlyArray<[method: string, route: string]> = [
	['GET', '/users/@me/nameplates'],
	['POST', '/users/@me/nameplates'],
	['PUT', '/users/@me/nameplates/{slot}'],
	['DELETE', '/users/@me/nameplates/{slot}'],
	['GET', '/guilds/{guild_id}/members/@me/cosmetics'],
	['PUT', '/guilds/{guild_id}/members/@me/cosmetics'],
	['PUT', '/users/@me/cosmetics/everywhere'],
	['DELETE', '/guilds/{guild_id}/members/{user_id}/cosmetics'],
	['PATCH', '/guilds/{guild_id}'],
];

function propertiesOf(document: OpenApiDocument, schema: string): Array<string> {
	return Object.keys(document.components.schemas[schema]?.properties ?? {});
}

/** Every property name anywhere under a schema (through anyOf, items and nested objects). */
function namesUnder(node: unknown): Array<string> {
	const names: Array<string> = [];
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) {
			value.forEach(walk);
		} else if (value !== null && typeof value === 'object') {
			const record = value as Record<string, unknown>;
			if (record.properties && typeof record.properties === 'object') {
				names.push(...Object.keys(record.properties));
			}
			Object.values(record).forEach(walk);
		}
	};
	walk(node);
	return names;
}

describe('personal name banners OpenAPI documents', () => {
	const publicDocument = load(PUBLIC_DOCUMENT);
	const adminDocument = load(ADMIN_DOCUMENT);

	test('every_personal_route_is_in_openapi', () => {
		const missing = PERSONAL_ROUTES.filter(
			([method, route]) => !(method.toLowerCase() in (publicDocument.paths[route] ?? {})),
		).map(([method, route]) => `${method} ${route}`);
		expect(missing).toEqual([]);

		// New shapes, exactly as the spec's wire names them.
		expect(propertiesOf(publicDocument, 'PersonalNameplateResponse')).toEqual([
			'id',
			'asset',
			'animated',
			'slot',
			'worn_in_count',
		]);
		expect(propertiesOf(publicDocument, 'PersonalNameplateListResponse')).toEqual(['nameplates', 'limits']);
		expect(namesUnder(publicDocument.components.schemas.PersonalNameplateListResponse)).toEqual(
			expect.arrayContaining(['max_personal_nameplates', 'upload_max_bytes']),
		);
		expect(propertiesOf(publicDocument, 'PersonalNameplateUploadRequest')).toEqual(['image']);
		expect(propertiesOf(publicDocument, 'MyGuildCosmeticsResponse')).toEqual([
			'nameplate_id',
			'personal_nameplate_id',
			'name_font_id',
			'personal_displayed',
			// Flag banners (FlagBannersOpenApi.test.ts).
			'flag',
			'flag_displayed',
			// Preset banners (PresetBannersOpenApi.test.ts).
			'preset',
			'preset_displayed',
			// Personal preset banners (PresetBannersOpenApi.test.ts).
			'personal_presets',
		]);

		// Changed request and response fields.
		expect(propertiesOf(publicDocument, 'MemberCosmeticsUpdateRequest')).toContain('personal_nameplate_id');
		expect(propertiesOf(publicDocument, 'MemberCosmeticsResetRequest')).toContain('personal_nameplate');
		expect(propertiesOf(publicDocument, 'CosmeticsEverywhereResponse')).toEqual([
			'guild_count',
			'skipped_count',
			'hidden_count',
		]);
		expect(propertiesOf(publicDocument, 'GuildUpdateRequest')).toContain('nameplate_flags');
		expect(propertiesOf(publicDocument, 'GuildResponse')).toContain('nameplate_flags');
		expect(namesUnder(publicDocument.components.schemas.MemberCosmeticsResponse)).toContain('personal');
		expect(propertiesOf(publicDocument, 'InstanceFeaturesSchema')).toContain('personal_nameplates');

		// Admin: the user response lists the banners, and the clear field exists.
		expect(propertiesOf(adminDocument, 'UserAdminResponseSchema')).toContain('personal_nameplates');
		expect(JSON.stringify(adminDocument.components.schemas.AdminUserClearFieldsRequest)).toContain(
			'"personal_nameplate"',
		);
	});

	test('no_personal_path_parameter_holds_a_banner_id', () => {
		// Lesson b: a path is written to access logs next to the caller's address, so the personal routes name the
		// caller's slot, never a banner id.
		const personalPaths = Object.keys(publicDocument.paths).filter((route) =>
			route.startsWith('/users/@me/nameplates'),
		);
		expect(personalPaths.sort()).toEqual(['/users/@me/nameplates', '/users/@me/nameplates/{slot}']);
		for (const route of personalPaths) {
			const templated = [...route.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
			const declared = Object.values(publicDocument.paths[route] ?? {}).flatMap((operation) =>
				(operation.parameters ?? []).filter((parameter) => parameter.in === 'path').map((parameter) => parameter.name),
			);
			for (const name of [...templated, ...declared]) {
				expect(name).toBe('slot');
			}
		}
	});
});
