// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import type {CosmeticFontRow, NameplateRow, WearerKey} from '@app/api/database/types/CosmeticsTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {addMemberRole, createRole, setupTestGuildWithMembers, updateMember} from '@app/api/guild/tests/GuildTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import {afterEach, beforeEach, describe, expect, test} from 'vitest';

const GUILD_ID = 1420000000000000001n;
const OTHER_GUILD_ID = 1420000000000000002n;
const CREATOR_ID = 1420000000000000100n;
const NAMEPLATE_ID = 1420000000000000500n;
const FONT_ID = 1420000000000000700n;

function nameplateRow(overrides: Partial<NameplateRow> = {}): NameplateRow {
	return {
		guild_id: GUILD_ID,
		nameplate_id: NAMEPLATE_ID,
		name: 'Aurora',
		hash: 'a_1f2e3d4c',
		animated: true,
		size_bytes: 123_456,
		creator_id: CREATOR_ID,
		created_at: new Date('2026-11-25T12:00:00Z'),
		available: true,
		version: 1,
		...overrides,
	};
}

function fontRow(overrides: Partial<CosmeticFontRow> = {}): CosmeticFontRow {
	return {
		scope: INSTANCE_SCOPE,
		font_id: FONT_ID,
		display_name: 'Cosmetics Sans',
		family: 'Cosmetics Sans',
		hash: '9a8b7c6d',
		format: 'ttf',
		size_bytes: 40_000,
		licence: 'OFL-1.1',
		licence_url: 'https://openfontlicense.org',
		attribution: 'The Cosmetics Sans authors',
		created_at: new Date('2026-11-25T12:00:00Z'),
		available: true,
		version: 1,
		...overrides,
	};
}

function wearerKeys(count: number): Array<WearerKey> {
	const keys: Array<WearerKey> = [];
	for (let index = 0; index < count; index++) {
		// Spread wearers over three guilds so pages cross guild boundaries.
		const guildId = 1420000000000001000n + BigInt(index % 3);
		keys.push({guild_id: guildId, user_id: 1420000000000002000n + BigInt(index)});
	}
	return keys;
}

function keyString(key: WearerKey): string {
	return `${key.guild_id}:${key.user_id}`;
}

async function pageAll<T extends WearerKey>(
	fetchPage: (after: WearerKey | undefined) => Promise<Array<T>>,
): Promise<Array<Array<T>>> {
	const pages: Array<Array<T>> = [];
	let after: WearerKey | undefined;
	for (;;) {
		const page = await fetchPage(after);
		if (page.length === 0) break;
		pages.push(page);
		const last = page[page.length - 1]!;
		after = {guild_id: last.guild_id, user_id: last.user_id};
		if (pages.length > 100) throw new Error('paging does not terminate');
	}
	return pages;
}

describe('NameplateRepository', () => {
	const repository = new NameplateRepository();

	test('nameplate_rows_round_trip_in_both_tables', async () => {
		const row = nameplateRow();
		await repository.create(row);
		expect(await repository.listByGuild(GUILD_ID)).toEqual([row]);
		expect(await repository.get(GUILD_ID, NAMEPLATE_ID)).toEqual(row);
		expect(await repository.getById(NAMEPLATE_ID)).toEqual({
			nameplate_id: NAMEPLATE_ID,
			guild_id: GUILD_ID,
			hash: 'a_1f2e3d4c',
			animated: true,
			available: true,
		});
		expect(await repository.listByGuild(OTHER_GUILD_ID)).toEqual([]);
		expect(await repository.getById(NAMEPLATE_ID + 1n)).toBeNull();
	});

	test('instance banners live in partition 0', async () => {
		const row = nameplateRow({guild_id: INSTANCE_SCOPE, nameplate_id: NAMEPLATE_ID + 9n});
		await repository.create(row);
		expect(await repository.listByGuild(INSTANCE_SCOPE)).toEqual([row]);
		expect((await repository.getById(NAMEPLATE_ID + 9n))?.guild_id).toBe(0n);
	});

	test('rename, markUnavailable and delete touch the right rows', async () => {
		await repository.create(nameplateRow());
		const renamed = await repository.rename(GUILD_ID, NAMEPLATE_ID, 'Borealis');
		expect(renamed?.name).toBe('Borealis');
		expect(renamed?.version).toBe(2);
		expect((await repository.listByGuild(GUILD_ID))[0]?.name).toBe('Borealis');
		expect(await repository.rename(GUILD_ID, NAMEPLATE_ID + 1n, 'Ghost')).toBeNull();
		expect(await repository.listByGuild(GUILD_ID)).toHaveLength(1);

		await repository.markUnavailable(GUILD_ID, NAMEPLATE_ID);
		expect((await repository.get(GUILD_ID, NAMEPLATE_ID))?.available).toBe(false);
		expect((await repository.getById(NAMEPLATE_ID))?.available).toBe(false);
		await repository.markUnavailable(GUILD_ID, NAMEPLATE_ID + 1n);
		expect(await repository.getById(NAMEPLATE_ID + 1n)).toBeNull();

		await repository.delete(GUILD_ID, NAMEPLATE_ID);
		expect(await repository.listByGuild(GUILD_ID)).toEqual([]);
		expect(await repository.getById(NAMEPLATE_ID)).toBeNull();
	});

	test('wearers_page_by_100', async () => {
		const keys = wearerKeys(250);
		for (const key of keys) {
			await repository.addWearer(NAMEPLATE_ID, key.guild_id, key.user_id);
		}
		await repository.addWearer(NAMEPLATE_ID + 1n, GUILD_ID, CREATOR_ID);
		expect(await repository.countWearers(NAMEPLATE_ID)).toBe(250);

		const pages = await pageAll((after) => repository.listWearers(NAMEPLATE_ID, after));
		expect(pages.map((page) => page.length)).toEqual([100, 100, 50]);
		const seen = pages.flat().map(keyString);
		expect(new Set(seen).size).toBe(250);
		expect(new Set(seen)).toEqual(new Set(keys.map(keyString)));
		for (const row of pages.flat()) expect(row.nameplate_id).toBe(NAMEPLATE_ID);

		const smallPages = await pageAll((after) => repository.listWearers(NAMEPLATE_ID, after, 7));
		expect(smallPages.flat().map(keyString)).toEqual(seen);
	});

	test('removeWearer removes exactly one wearer', async () => {
		await repository.addWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID);
		await repository.addWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID + 1n);
		await repository.addWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID);
		expect(await repository.countWearers(NAMEPLATE_ID)).toBe(2);
		await repository.removeWearer(NAMEPLATE_ID, GUILD_ID, CREATOR_ID);
		expect(await repository.listWearers(NAMEPLATE_ID)).toEqual([
			{nameplate_id: NAMEPLATE_ID, guild_id: GUILD_ID, user_id: CREATOR_ID + 1n},
		]);
	});
});

describe('CosmeticFontRepository', () => {
	const repository = new CosmeticFontRepository();

	test('font rows round trip in the instance scope', async () => {
		const row = fontRow();
		await repository.create(row);
		await repository.create(fontRow({font_id: FONT_ID + 1n, family: 'Cosmetics Serif', format: 'otf'}));
		expect(await repository.get(FONT_ID)).toEqual(row);
		expect((await repository.list()).map((font) => font.font_id)).toEqual([FONT_ID, FONT_ID + 1n]);
		expect(await repository.get(FONT_ID + 5n)).toBeNull();
	});

	test('update changes metadata only, delete removes the row', async () => {
		await repository.create(fontRow());
		const updated = await repository.update(FONT_ID, {display_name: 'Cosmetic Sans', available: false});
		expect(updated?.display_name).toBe('Cosmetic Sans');
		expect(updated?.available).toBe(false);
		expect(updated?.hash).toBe('9a8b7c6d');
		expect(updated?.version).toBe(2);
		expect(await repository.get(FONT_ID)).toEqual(updated);
		expect(await repository.update(FONT_ID + 1n, {display_name: 'Ghost'})).toBeNull();
		expect(await repository.list()).toHaveLength(1);
		await repository.delete(FONT_ID);
		expect(await repository.list()).toEqual([]);
	});

	test('font wearers page by 100', async () => {
		const keys = wearerKeys(250);
		for (const key of keys) {
			await repository.addWearer(FONT_ID, key.guild_id, key.user_id);
		}
		await repository.removeWearer(FONT_ID, keys[0]!.guild_id, keys[0]!.user_id);
		const pages = await pageAll((after) => repository.listWearers(FONT_ID, after));
		expect(pages.map((page) => page.length)).toEqual([100, 100, 49]);
		const seen = pages.flat().map(keyString);
		expect(new Set(seen)).toEqual(new Set(keys.slice(1).map(keyString)));
		for (const row of pages.flat()) expect(row.font_id).toBe(FONT_ID);
	});
});

describe('member and guild cosmetics columns', () => {
	let harness: ApiTestHarness;
	beforeEach(async () => {
		harness = await createApiTestHarness();
	});
	afterEach(async () => {
		await harness?.shutdown();
	});

	async function readCosmetics(guildId: GuildID, userId: UserID) {
		const member = await new GuildRepository().getMember(guildId, userId);
		expect(member).not.toBeNull();
		return {
			nameplateId: member!.nameplateId,
			nameplateHash: member!.nameplateHash,
			nameplateSourceGuildId: member!.nameplateSourceGuildId,
			nameFontId: member!.nameFontId,
			nameFontHash: member!.nameFontHash,
		};
	}

	test('a new member has no cosmetics', async () => {
		const {guild, members} = await setupTestGuildWithMembers(harness, 1);
		expect(await readCosmetics(createGuildID(BigInt(guild.id)), createUserID(BigInt(members[0]!.userId)))).toEqual({
			nameplateId: null,
			nameplateHash: null,
			nameplateSourceGuildId: null,
			nameFontId: null,
			nameFontHash: null,
		});
	});

	test('nick_and_role_changes_keep_cosmetics', async () => {
		const {owner, guild, members} = await setupTestGuildWithMembers(harness, 1);
		const guildId = createGuildID(BigInt(guild.id));
		const target = members[0]!;
		const userId = createUserID(BigInt(target.userId));
		const repository = new GuildRepository();
		const before = await repository.getMember(guildId, userId);
		await repository.upsertMember(
			{
				...before!.toRow(),
				nameplate_id: NAMEPLATE_ID,
				nameplate_hash: 'a_1f2e3d4c',
				nameplate_source_guild_id: OTHER_GUILD_ID,
				name_font_id: FONT_ID,
				name_font_hash: '9a8b7c6d',
			},
			before!.toRow(),
		);
		const worn = {
			nameplateId: NAMEPLATE_ID,
			nameplateHash: 'a_1f2e3d4c',
			nameplateSourceGuildId: OTHER_GUILD_ID,
			nameFontId: FONT_ID,
			nameFontHash: '9a8b7c6d',
		};
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		await updateMember(harness, owner.token, guild.id, target.userId, {nick: 'Renamed'});
		expect((await repository.getMember(guildId, userId))?.nickname).toBe('Renamed');
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		const role = await createRole(harness, owner.token, guild.id, {name: 'Dressed'});
		await addMemberRole(harness, owner.token, guild.id, target.userId, role.id);
		expect((await repository.getMember(guildId, userId))?.roleIds.has(BigInt(role.id) as never)).toBe(true);
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		const otherRole = await createRole(harness, owner.token, guild.id, {name: 'Restyled'});
		await updateMember(harness, owner.token, guild.id, target.userId, {roles: [otherRole.id]});
		expect(await readCosmetics(guildId, userId)).toEqual(worn);

		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guild.id}/members/${target.userId}`)
			.body({communication_disabled_until: new Date(Date.now() + 60 * 60 * 1000).toISOString()})
			.expect(HTTP_STATUS.OK)
			.execute();
		expect((await repository.getMember(guildId, userId))?.communicationDisabledUntil).not.toBeNull();
		expect(await readCosmetics(guildId, userId)).toEqual(worn);
	});

	test('blocklist_set_round_trips', async () => {
		const {guild} = await setupTestGuildWithMembers(harness, 0);
		const guildId = createGuildID(BigInt(guild.id));
		const repository = new GuildRepository();
		const initial = await repository.findUnique(guildId);
		expect(initial?.nameplateBlocklist).toEqual(new Set());

		const blocked = new Set([NAMEPLATE_ID, NAMEPLATE_ID + 1n]);
		const updated = await repository.upsertPartial(guildId, {nameplate_blocklist: blocked}, initial!.toRow());
		expect(updated.nameplateBlocklist).toEqual(blocked);
		const reread = await repository.findUnique(guildId);
		expect(reread?.nameplateBlocklist).toEqual(blocked);
		expect(reread?.toRow().nameplate_blocklist).toEqual(blocked);

		const renamed = await repository.upsertPartial(guildId, {name: 'Still blocking'}, reread!.toRow());
		expect(renamed.nameplateBlocklist).toEqual(blocked);

		const cleared = await repository.upsertPartial(guildId, {nameplate_blocklist: null}, renamed.toRow());
		expect(cleared.nameplateBlocklist).toEqual(new Set());
	});
});
