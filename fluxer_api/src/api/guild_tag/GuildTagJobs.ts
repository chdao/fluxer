// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildTagJob} from '@app/api/guild_tag/GuildTagService';
import {z} from 'zod';

const Snowflake = z
	.string()
	.regex(/^\d{1,20}$/)
	.transform((value) => BigInt(value));

const LedgerScore = z
	.string()
	.regex(/^\d{1,16}$/)
	.transform((value) => Number(value));

const GuildTagJobPayload = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('tag_gone'), guildId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('reconcile'), guildId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('tag_edit'), guildId: Snowflake, ledgerAt: LedgerScore.optional()}),
	z.object({kind: z.literal('wearer_left'), guildId: Snowflake, userId: Snowflake}),
	z.object({kind: z.literal('reconcile_all')}),
]);

/** A `clearGuildTagWearers` payload (ids as decimal strings) as a job. */
export function parseGuildTagJob(payload: unknown): GuildTagJob {
	return GuildTagJobPayload.parse(payload);
}
