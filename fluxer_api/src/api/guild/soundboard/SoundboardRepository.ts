// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID, SoundboardSoundID} from '@app/api/BrandedTypes';
import {
	deleteOneOrMany,
	fetchMany,
	fetchOne,
	fetchPage,
	type PagedQueryResult,
	upsertOne,
} from '@app/api/database/CassandraQueryExecution';
import type {GuildSoundboardSoundRow} from '@app/api/database/types/GuildTypes';
import {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {GuildSoundboardSounds} from '@app/api/Tables';

const LIST_SOUNDS_CQL = GuildSoundboardSounds.select({
	where: GuildSoundboardSounds.where.eq('guild_id'),
});
const SCAN_SOUNDS_CQL = GuildSoundboardSounds.select();
const FETCH_SOUND_CQL = GuildSoundboardSounds.select({
	where: [GuildSoundboardSounds.where.eq('guild_id'), GuildSoundboardSounds.where.eq('sound_id')],
	limit: 1,
});

export class SoundboardRepository {
	async listSounds(guildId: GuildID): Promise<Array<GuildSoundboardSound>> {
		const rows = await fetchMany<GuildSoundboardSoundRow>(LIST_SOUNDS_CQL.bind({guild_id: guildId}));
		return rows.map((row) => new GuildSoundboardSound(row));
	}

	async getSound(guildId: GuildID, soundId: SoundboardSoundID): Promise<GuildSoundboardSound | null> {
		const row = await fetchOne<GuildSoundboardSoundRow>(FETCH_SOUND_CQL.bind({guild_id: guildId, sound_id: soundId}));
		return row ? new GuildSoundboardSound(row) : null;
	}

	/** Every guild's sounds, a page at a time (one-off maintenance such as the Opus conversion). */
	async *scanAllSounds(pageSize = 100): AsyncGenerator<GuildSoundboardSound> {
		let pageState: string | null = null;
		do {
			const page: PagedQueryResult<GuildSoundboardSoundRow> = await fetchPage(SCAN_SOUNDS_CQL.bind({}), undefined, {
				pageSize,
				pageState,
			});
			for (const row of page.rows) yield new GuildSoundboardSound(row);
			pageState = page.pageState;
		} while (pageState);
	}

	async upsertSound(sound: GuildSoundboardSound): Promise<GuildSoundboardSound> {
		await upsertOne(GuildSoundboardSounds.upsertAll(sound.toRow()));
		return sound;
	}

	async deleteSound(guildId: GuildID, soundId: SoundboardSoundID): Promise<void> {
		await deleteOneOrMany(GuildSoundboardSounds.deleteByPk({guild_id: guildId, sound_id: soundId}));
	}

	async deleteAllSounds(guildId: GuildID): Promise<void> {
		await deleteOneOrMany(GuildSoundboardSounds.deletePartition({guild_id: guildId}));
	}
}
