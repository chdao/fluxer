// SPDX-License-Identifier: AGPL-3.0-or-later

// The schema modules import each other in a cycle that only resolves when channels load first.
import '@fluxer/schema/src/domains/channel/ChannelSchemas';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {GuildMemberResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';
import {GuildUpdateRequest} from '@fluxer/schema/src/domains/guild/GuildRequestSchemas';
import {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {
	GuildTagCardResponse,
	GuildTagResponse,
	GuildTagSetRequest,
	GuildTagUpdateEvent,
	GuildTagWearRequest,
	GuildTagWearResponse,
} from '@fluxer/schema/src/domains/guild/GuildTagSchemas';
import {InstanceFeaturesSchema} from '@fluxer/schema/src/domains/instance/InstanceSchemas';
import {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';
import {describe, expect, it} from 'vitest';
import type {z} from 'zod';

/** `packages/constants/fixtures/guild_tags/`, shared with the gateway and the client (README there). */
const FIXTURES = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../../../constants/fixtures/guild_tags',
);

function readFixture(name: string): unknown {
	return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

const FIXTURE_SCHEMAS: Record<string, z.ZodType> = {
	'guild_tag.json': GuildTagResponse,
	'guild_tag_unicode_badge.json': GuildTagResponse,
	'guild_tag_no_badge.json': GuildTagResponse,
	'guild_with_tag.json': GuildResponse,
	'guild_without_tag.json': GuildResponse,
	'set_tag_request.json': GuildTagSetRequest,
	'set_tag_unicode_request.json': GuildTagSetRequest,
	'user_with_tag.json': UserPartialResponse,
	'member_with_tag.json': GuildMemberResponse,
	'wear_request.json': GuildTagWearRequest,
	'wear_clear_request.json': GuildTagWearRequest,
	'wear_response.json': GuildTagWearResponse,
	'wear_cleared_response.json': GuildTagWearResponse,
	'tag_card.json': GuildTagCardResponse,
	'tag_card_without_invite.json': GuildTagCardResponse,
	'guild_tag_update_event.json': GuildTagUpdateEvent,
	'guild_tag_update_removed_event.json': GuildTagUpdateEvent,
	'patch_hide_other_tags_request.json': GuildUpdateRequest,
	'patch_legacy_request.json': GuildUpdateRequest,
	'discovery_features.json': InstanceFeaturesSchema.pick({guild_tags: true}).strict(),
};

describe('community tag schemas', () => {
	it('fixtures_parse_with_the_schemas', () => {
		const files = fs.readdirSync(FIXTURES).filter((name) => name.endsWith('.json'));
		for (const name of files) {
			if (name === 'text_validation.json' || name === 'ready_gateway_features.json') continue;
			const schema = FIXTURE_SCHEMAS[name];
			expect(schema, `no schema for ${name}`).toBeDefined();
			const result = schema!.safeParse(readFixture(name));
			expect(result.success, `${name}: ${result.error?.message}`).toBe(true);
		}
	});

	it('responses_keep_the_tag_key', () => {
		const user = UserPartialResponse.parse(readFixture('user_with_tag.json'));
		expect(user.tag?.guild_id).toBe('1530000000000000001');
		const guild = GuildResponse.parse(readFixture('guild_with_tag.json'));
		expect(guild.tag?.invite_code).toBe('cubehq');
		expect(GuildResponse.parse(readFixture('guild_without_tag.json')).tag).toBeNull();
	});

	it('nameplate_flags_mask_accepts_every_subset_of_1_2_4_8_16', () => {
		for (const mask of [1, 2, 4, 5, 8, 9, 12, 13, 16, 31]) {
			expect(GuildUpdateRequest.safeParse({nameplate_flags: 0, nameplate_flags_mask: mask}).success, `${mask}`).toBe(
				true,
			);
		}
		for (const mask of [0, 32, 33, 64, -1]) {
			expect(GuildUpdateRequest.safeParse({nameplate_flags: 0, nameplate_flags_mask: mask}).success, `${mask}`).toBe(
				false,
			);
		}
	});

	it('wear_request_takes_a_snowflake_or_null', () => {
		expect(GuildTagWearRequest.parse({guild_id: '1530000000000000001'}).guild_id).toBe(1530000000000000001n);
		expect(GuildTagWearRequest.parse({guild_id: null}).guild_id).toBeNull();
		expect(GuildTagWearRequest.safeParse({}).success).toBe(false);
		expect(GuildTagWearRequest.safeParse({guild_id: 'abc'}).success).toBe(false);
	});
});
