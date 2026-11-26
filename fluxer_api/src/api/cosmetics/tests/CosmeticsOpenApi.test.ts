// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, test} from 'vitest';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');

interface OpenApiDocument {
	paths: Record<string, Record<string, unknown>>;
	components: {schemas: Record<string, {properties?: Record<string, unknown>; required?: Array<string>}>};
}

function load(relative: string): OpenApiDocument {
	return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8')) as OpenApiDocument;
}

// The generator writes the public routes to the API's document and the /admin routes to the
// admin panel's document, so each spec route is looked up in the document that carries it.
const PUBLIC_DOCUMENT = 'fluxer_api/src/api/openapi/openapi.json';
const ADMIN_DOCUMENT = 'fluxer_admin/openapi-admin.json';

// Spec section 5.4, every route with its method, written as the spec writes it ({g}, {u}, {id}).
const SPEC_ROUTES: ReadonlyArray<[method: string, route: string]> = [
	['GET', '/cosmetics/catalogue'],
	['GET', '/guilds/{g}/nameplates'],
	['POST', '/guilds/{g}/nameplates'],
	['PATCH', '/guilds/{g}/nameplates/{id}'],
	['DELETE', '/guilds/{g}/nameplates/{id}'],
	['PUT', '/guilds/{g}/members/@me/cosmetics'],
	['PUT', '/users/@me/cosmetics/everywhere'],
	['DELETE', '/guilds/{g}/members/{u}/cosmetics'],
	['GET', '/guilds/{g}/nameplate-blocklist'],
	['PUT', '/guilds/{g}/nameplate-blocklist'],
	['GET', '/admin/cosmetics/nameplates'],
	['POST', '/admin/cosmetics/nameplates'],
	['PATCH', '/admin/cosmetics/nameplates/{id}'],
	['DELETE', '/admin/cosmetics/nameplates/{id}'],
	['GET', '/admin/cosmetics/fonts'],
	['POST', '/admin/cosmetics/fonts'],
	['PATCH', '/admin/cosmetics/fonts/{id}'],
	['DELETE', '/admin/cosmetics/fonts/{id}'],
	['GET', '/admin/guilds/{g}/nameplates'],
	['DELETE', '/admin/guilds/{g}/nameplates/{id}'],
];

// Path parameters are compared by position only: `{g}` matches `{guild_id}`, `{id}` matches `{font_id}`.
function shape(route: string): string {
	return route.replace(/\{[^}]+\}/g, '{}');
}

function hasOperation(document: OpenApiDocument, method: string, route: string): boolean {
	const wanted = shape(route);
	return Object.entries(document.paths).some(
		([documentPath, operations]) => shape(documentPath) === wanted && method.toLowerCase() in operations,
	);
}

describe('cosmetics OpenAPI documents', () => {
	const publicDocument = load(PUBLIC_DOCUMENT);
	const adminDocument = load(ADMIN_DOCUMENT);

	test('every_spec_route_is_in_openapi', () => {
		const missing = SPEC_ROUTES.filter(([method, route]) => {
			const document = route.startsWith('/admin/') ? adminDocument : publicDocument;
			return !hasOperation(document, method, route);
		}).map(([method, route]) => `${method} ${route}`);
		expect(missing).toEqual([]);
	});

	test('spec_shapes_are_in_openapi', () => {
		const schemas = publicDocument.components.schemas;
		expect(Object.keys(schemas.NameplateResponse?.properties ?? {})).toEqual(
			expect.arrayContaining(['id', 'guild_id', 'name', 'asset', 'animated', 'user', 'worn_by']),
		);
		expect(Object.keys(schemas.CosmeticFontResponse?.properties ?? {})).toEqual(
			expect.arrayContaining([
				'id',
				'display_name',
				'family',
				'asset',
				'format',
				'licence',
				'licence_url',
				'attribution',
			]),
		);
		expect(Object.keys(schemas.GuildMemberResponse?.properties ?? {})).toContain('cosmetics');
	});

	test('member_cosmetics_schema_names_no_source_guild', () => {
		const schema = publicDocument.components.schemas.MemberCosmeticsResponse;
		expect(schema).toBeDefined();
		const names: Array<string> = [];
		const walk = (node: unknown): void => {
			if (Array.isArray(node)) {
				node.forEach(walk);
			} else if (node !== null && typeof node === 'object') {
				const record = node as Record<string, unknown>;
				if (record.properties && typeof record.properties === 'object') {
					names.push(...Object.keys(record.properties));
				}
				Object.values(record).forEach(walk);
			}
		};
		walk(schema);
		expect(names).toEqual(expect.arrayContaining(['nameplate', 'name_font', 'id', 'asset', 'format', 'family']));
		expect(names.filter((name) => /guild/i.test(name))).toEqual([]);
	});
});
