// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PresenceActivityResponse} from '@fluxer/schema/src/domains/user/PresenceActivitySchemas';
import {describe, expect, test} from 'vitest';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');

interface OpenApiDocument {
	paths: Record<string, Record<string, unknown>>;
	components: {schemas: Record<string, {properties?: Record<string, unknown>}>};
}

function load(relative: string): OpenApiDocument {
	return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8')) as OpenApiDocument;
}

// The generator writes the public routes to the API's document and the /admin routes to the admin panel's.
const PUBLIC_DOCUMENT = 'fluxer_api/src/api/openapi/openapi.json';
const ADMIN_DOCUMENT = 'fluxer_admin/openapi-admin.json';

// The plan's three routes (spec 6.6, 6.7; the own lookup a POST since 2026-11-28) and the unblock added in
// review, so a mistaken block can be undone.
const GAME_ICON_ROUTES: ReadonlyArray<[method: string, route: string]> = [
	['POST', '/game-icons/steam/lookup'],
	['GET', '/admin/game-icons'],
	['DELETE', '/admin/game-icons/steam/{app_id}'],
	['POST', '/admin/game-icons/steam/{app_id}/unblock'],
];

describe('game icons OpenAPI documents', () => {
	const publicDocument = load(PUBLIC_DOCUMENT);
	const adminDocument = load(ADMIN_DOCUMENT);

	test('every_game_icon_route_is_in_openapi', () => {
		const missing = GAME_ICON_ROUTES.filter(([method, route]) => {
			const document = route.startsWith('/admin/') ? adminDocument : publicDocument;
			return !(method.toLowerCase() in (document.paths[route] ?? {}));
		}).map(([method, route]) => `${method} ${route}`);
		expect(missing).toEqual([]);
		expect(publicDocument.paths['/game-icons/steam/{app_id}']).toBeUndefined();
		expect(Object.keys(publicDocument.components.schemas.OwnGameIconLookupRequest?.properties ?? {})).toEqual([
			'app_id',
		]);
		expect(Object.keys(publicDocument.components.schemas.OwnGameIconResponse?.properties ?? {})).toEqual(['icon']);
		expect(Object.keys(publicDocument.components.schemas.GameIconRef?.properties ?? {})).toEqual([
			'source',
			'hash',
			'cover',
		]);
	});

	// Activities travel over the gateway, not HTTP, so no OpenAPI document carries them: the published shape is
	// the schema package's `PresenceActivityResponse`, which the gateway docs describe.
	test('published_activity_has_icon_and_no_steam_app_id', () => {
		const keys = Object.keys(PresenceActivityResponse.shape);
		expect(keys).toContain('icon');
		expect(keys).not.toContain('steam_app_id');
	});
});
