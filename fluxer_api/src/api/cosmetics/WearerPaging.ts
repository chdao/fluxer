// SPDX-License-Identifier: AGPL-3.0-or-later

import {fetchMany} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, QueryTemplate} from '@app/api/database/CassandraTypes';
import type {WearerKey} from '@app/api/database/types/CosmeticsTypes';

export const WEARER_PAGE_SIZE = 100;

/**
 * The three reads of a wearer table `PRIMARY KEY ((partition), guild_id, user_id)`, each for a
 * given page size:
 * - `first`: `partition = ?`
 * - `sameGuildAfter`: `partition = ? AND guild_id = ? AND user_id > ?`
 * - `laterGuilds`: `partition = ? AND guild_id > ?`
 *
 * Every one pins the partition, so `PostgresKvQueryExecutor` plans it as a key-prefix range.
 */
export interface WearerQueries {
	first(limit: number): QueryTemplate;
	sameGuildAfter(limit: number): QueryTemplate;
	laterGuilds(limit: number): QueryTemplate;
}

/** Builds a query template once per page size. */
export function perLimit(build: (limit: number) => QueryTemplate): (limit: number) => QueryTemplate {
	const templates = new Map<number, QueryTemplate>();
	return (limit) => {
		let template = templates.get(limit);
		if (!template) {
			template = build(limit);
			templates.set(limit, template);
		}
		return template;
	};
}

/** Pages the wearers of one banner or font in clustering order `(guild_id, user_id)`. */
export async function pageWearers<Row extends WearerKey>(
	queries: WearerQueries,
	partition: CassandraParams,
	afterKey: WearerKey | undefined,
	limit: number,
): Promise<Array<Row>> {
	const pageSize = Math.max(1, Math.floor(limit));
	if (!afterKey) {
		return fetchMany<Row>(queries.first(pageSize).bind(partition));
	}
	const sameGuild = await fetchMany<Row>(
		queries.sameGuildAfter(pageSize).bind({...partition, guild_id: afterKey.guild_id, user_id: afterKey.user_id}),
	);
	if (sameGuild.length >= pageSize) return sameGuild;
	const laterGuilds = await fetchMany<Row>(
		queries.laterGuilds(pageSize - sameGuild.length).bind({...partition, guild_id: afterKey.guild_id}),
	);
	return [...sameGuild, ...laterGuilds];
}
