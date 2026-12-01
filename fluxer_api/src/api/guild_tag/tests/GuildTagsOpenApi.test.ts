// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, test} from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

interface Document {
	paths: Record<string, Record<string, unknown>>;
	components: {schemas: Record<string, {properties?: Record<string, unknown>}>};
}

function load(relative: string): Document {
	return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8')) as Document;
}

describe('community tags in the OpenAPI documents', () => {
	const api = load('fluxer_api/src/api/openapi/openapi.json');
	const admin = load('fluxer_admin/openapi-admin.json');

	test('the_routes_are_documented', () => {
		expect(Object.keys(api.paths['/guilds/{guild_id}/tag'] ?? {}).sort()).toEqual(['delete', 'put']);
		expect(Object.keys(api.paths['/users/@me/guild-tag'] ?? {}).sort()).toEqual(['get', 'put']);
		expect(Object.keys(api.paths['/guild-tags/{guild_id}'] ?? {})).toEqual(['get']);
	});

	test('users_and_guilds_name_the_tag', () => {
		const schemas = api.components.schemas;
		expect(Object.keys(schemas.UserPartialResponse?.properties ?? {})).toContain('tag');
		expect(Object.keys(schemas.GuildResponse?.properties ?? {})).toContain('tag');
		expect(Object.keys(schemas.UserGuildTagResponse?.properties ?? {}).sort()).toEqual(['badge', 'guild_id', 'text']);
		expect(JSON.stringify(api)).toContain('"guild_tags"');
	});

	test('the_admin_clear_fields_list_guild_tag_and_tag', () => {
		const text = JSON.stringify(admin);
		expect(text).toContain('"guild_tag"');
		expect(text).toContain('"feature_guild_tags"');
		expect(text).toMatch(/"embed_splash",\s*"tag"/);
	});
});
