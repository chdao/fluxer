// SPDX-License-Identifier: AGPL-3.0-or-later

import type {CosmeticsChoice} from '@app/api/cosmetics/WearCheck';
import {z} from 'zod';

/** The worker task that writes a "set everywhere" choice to each community. */
export const APPLY_COSMETICS_EVERYWHERE_TASK = 'applyCosmeticsEverywhere';

/** Member writes in flight inside one job. */
export const EVERYWHERE_CONCURRENCY = 10;

/**
 * A "set everywhere" job: the communities counted when the request was answered (never one joined later), and
 * the choice, whose omitted fields stay omitted.
 */
export interface ApplyEverywhereJob {
	userId: bigint;
	guildIds: Array<bigint>;
	choice: CosmeticsChoice;
}

/** What one community's write did. Only `applied` dispatched a `GUILD_MEMBER_UPDATE`. */
export type EverywhereWriteOutcome = 'applied' | 'unchanged' | 'refused' | 'not_member';

export interface ApplyEverywhereResult {
	applied: number;
	unchanged: number;
	/** The wear check failed when the job ran: a source left, a banner deleted or blocked since the 202. */
	refused: number;
	/** Left the community since the 202. */
	notMember: number;
}

const Snowflake = z
	.string()
	.regex(/^\d{1,20}$/)
	.transform((value) => BigInt(value));

const ApplyEverywherePayload = z.object({
	userId: Snowflake,
	guildIds: z.array(Snowflake),
	nameplateId: Snowflake.nullable().optional(),
	nameFontId: Snowflake.nullable().optional(),
});

/** The job as a worker payload: ids as decimal strings; an omitted field is absent, a removal is null. */
export function applyEverywhereJobToPayload(job: ApplyEverywhereJob): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		userId: job.userId.toString(),
		guildIds: job.guildIds.map((id) => id.toString()),
	};
	if (job.choice.nameplateId !== undefined) payload.nameplateId = job.choice.nameplateId?.toString() ?? null;
	if (job.choice.nameFontId !== undefined) payload.nameFontId = job.choice.nameFontId?.toString() ?? null;
	return payload;
}

export function parseApplyEverywhereJob(payload: unknown): ApplyEverywhereJob {
	const parsed = ApplyEverywherePayload.parse(payload);
	const choice: CosmeticsChoice = {};
	if (parsed.nameplateId !== undefined) choice.nameplateId = parsed.nameplateId;
	if (parsed.nameFontId !== undefined) choice.nameFontId = parsed.nameFontId;
	return {userId: parsed.userId, guildIds: parsed.guildIds, choice};
}

/** Queues a "set everywhere" job. No job key: two requests in a row must both run, in order. */
export async function enqueueApplyEverywhere(job: ApplyEverywhereJob): Promise<void> {
	const {getWorkerService} = await import('@app/api/middleware/ServiceRegistry');
	await getWorkerService().addJob(APPLY_COSMETICS_EVERYWHERE_TASK, applyEverywhereJobToPayload(job));
}
