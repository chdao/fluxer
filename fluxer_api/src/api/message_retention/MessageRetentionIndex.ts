// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';
import {deleteOneOrMany, fetchMany, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {MessageRetentionGuildRow} from '@app/api/database/types/MessageRetentionTypes';
import {MessageRetentionGuilds} from '@app/api/Tables';

/** The index's only partition. */
const BUCKET = 0;
const PAGE = 500;

const FIRST = MessageRetentionGuilds.select({
	columns: ['guild_id'],
	where: MessageRetentionGuilds.where.eq('bucket'),
	limit: PAGE,
});
const AFTER = MessageRetentionGuilds.select({
	columns: ['guild_id'],
	where: [MessageRetentionGuilds.where.eq('bucket'), MessageRetentionGuilds.where.gt('guild_id', 'after')],
	limit: PAGE,
});

/** The communities that have set a message retention value somewhere (`message_retention_guilds`). */
export interface MessageRetentionIndex {
	add(guildId: GuildID): Promise<void>;
	remove(guildId: GuildID): Promise<void>;
	list(): Promise<Array<GuildID>>;
}

export const messageRetentionIndex: MessageRetentionIndex = {
	async add(guildId) {
		await upsertOne(MessageRetentionGuilds.upsertAll({bucket: BUCKET, guild_id: guildId}));
	},
	async remove(guildId) {
		await deleteOneOrMany(MessageRetentionGuilds.deleteByPk({bucket: BUCKET, guild_id: guildId}));
	},
	async list() {
		const out: Array<GuildID> = [];
		let after: GuildID | null = null;
		for (;;) {
			const rows: Array<Pick<MessageRetentionGuildRow, 'guild_id'>> = await fetchMany(
				after === null ? FIRST.bind({bucket: BUCKET}) : AFTER.bind({bucket: BUCKET, after}),
			);
			for (const row of rows) out.push(row.guild_id);
			if (rows.length < PAGE) return out;
			after = rows[rows.length - 1]!.guild_id;
		}
	},
};
