// SPDX-License-Identifier: AGPL-3.0-or-later

import {pageWearers, perLimit, WEARER_PAGE_SIZE, type WearerQueries} from '@app/api/cosmetics/WearerPaging';
import {deleteOneOrMany, fetchMany, fetchOne, upsertOne} from '@app/api/database/CassandraQueryExecution';
import {Db, nextVersion} from '@app/api/database/CassandraTypes';
import type {
	CosmeticFontMetaUpdate,
	CosmeticFontRow,
	FontWearerRow,
	WearerKey,
} from '@app/api/database/types/CosmeticsTypes';
import {CosmeticFonts, FontWearers} from '@app/api/Tables';
import {INSTANCE_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';

/** Where a font file is stored in the CDN bucket: `cosmetic-fonts/{font_id}/{hash}.{ttf|otf}`. */
export function cosmeticFontStorageKey(row: Pick<CosmeticFontRow, 'font_id' | 'hash' | 'format'>): string {
	return `cosmetic-fonts/${row.font_id}/${row.hash}.${row.format}`;
}

const LIST_FONTS = CosmeticFonts.select({where: CosmeticFonts.where.eq('scope')});
const GET_FONT = CosmeticFonts.select({
	where: [CosmeticFonts.where.eq('scope'), CosmeticFonts.where.eq('font_id')],
	limit: 1,
});
const WEARER_QUERIES: WearerQueries = {
	first: perLimit((limit) => FontWearers.select({where: FontWearers.where.eq('font_id'), limit})),
	sameGuildAfter: perLimit((limit) =>
		FontWearers.select({
			where: [FontWearers.where.eq('font_id'), FontWearers.where.eq('guild_id'), FontWearers.where.gt('user_id')],
			limit,
		}),
	),
	laterGuilds: perLimit((limit) =>
		FontWearers.select({where: [FontWearers.where.eq('font_id'), FontWearers.where.gt('guild_id')], limit}),
	),
};

/**
 * Instance fonts (spec section 5.1): `cosmetic_fonts` has one partition, `scope = INSTANCE_SCOPE`, and
 * `font_wearers` finds the members wearing a font without scanning members. Every statement is
 * a key or key-prefix read, so the Postgres key-value backend plans it without a scan.
 */
export class CosmeticFontRepository {
	async create(row: CosmeticFontRow): Promise<void> {
		await upsertOne(CosmeticFonts.upsertAll({...row, scope: INSTANCE_SCOPE}));
	}

	async get(fontId: bigint): Promise<CosmeticFontRow | null> {
		return fetchOne<CosmeticFontRow>(GET_FONT.bind({scope: INSTANCE_SCOPE, font_id: fontId}));
	}

	async list(): Promise<Array<CosmeticFontRow>> {
		return fetchMany<CosmeticFontRow>(LIST_FONTS.bind({scope: INSTANCE_SCOPE}));
	}

	/**
	 * Changes a font's metadata (the bytes, family and hash never change). Null if there is no font, including
	 * one deleted between the read and the write (the partial row such a write leaves is deleted).
	 */
	async update(fontId: bigint, meta: CosmeticFontMetaUpdate): Promise<CosmeticFontRow | null> {
		const current = await this.get(fontId);
		if (!current) return null;
		const version = nextVersion(current.version);
		const next: CosmeticFontRow = {
			...current,
			display_name: meta.display_name ?? current.display_name,
			licence: meta.licence ?? current.licence,
			licence_url: meta.licence_url ?? current.licence_url,
			attribution: meta.attribution ?? current.attribution,
			available: meta.available ?? current.available,
			version,
		};
		const patch = {
			display_name: Db.set(next.display_name),
			licence: Db.set(next.licence),
			licence_url: Db.set(next.licence_url),
			attribution: Db.set(next.attribution),
			available: Db.set(next.available),
			version: Db.set(version),
		};
		await upsertOne(CosmeticFonts.patchByPk({scope: INSTANCE_SCOPE, font_id: fontId}, patch));
		// A patch writes a missing row: if the font was deleted meanwhile, the delete wins.
		const written = await this.get(fontId);
		if (written == null || written.hash == null || written.family == null) {
			if (written) await this.delete(fontId);
			return null;
		}
		return next;
	}

	/** Deletes the font row. Wearer rows are cleared by the caller, through `listWearers`. */
	async delete(fontId: bigint): Promise<void> {
		await deleteOneOrMany(CosmeticFonts.deleteByPk({scope: INSTANCE_SCOPE, font_id: fontId}));
	}

	async addWearer(fontId: bigint, guildId: bigint, userId: bigint): Promise<void> {
		await upsertOne(FontWearers.insert({font_id: fontId, guild_id: guildId, user_id: userId}));
	}

	async removeWearer(fontId: bigint, guildId: bigint, userId: bigint): Promise<void> {
		await deleteOneOrMany(FontWearers.deleteByPk({font_id: fontId, guild_id: guildId, user_id: userId}));
	}

	/** One page of wearers in `(guild_id, user_id)` order; pass the last row's key to continue. */
	async listWearers(fontId: bigint, afterKey?: WearerKey, limit = WEARER_PAGE_SIZE): Promise<Array<FontWearerRow>> {
		return pageWearers<FontWearerRow>(WEARER_QUERIES, {font_id: fontId}, afterKey, limit);
	}
}
