// SPDX-License-Identifier: AGPL-3.0-or-later

import {withRetryingLock} from '@app/api/channel/utils/RetryingLock';
import type {CosmeticsChoice} from '@app/api/cosmetics/WearCheck';
import type {ICacheService} from '@pkgs/cache/src/ICacheService';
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
	/** A snowflake taken when the request was answered: a later request has a larger id. */
	requestId: bigint;
	userId: bigint;
	guildIds: Array<bigint>;
	choice: CosmeticsChoice;
}

/** What one community's write did. Only `applied` dispatched a `GUILD_MEMBER_UPDATE`. */
export type EverywhereWriteOutcome = 'applied' | 'unchanged' | 'refused' | 'not_member' | 'superseded';

export interface ApplyEverywhereResult {
	applied: number;
	unchanged: number;
	/** The wear check failed when the job ran: a source left, a banner deleted or blocked since the 202. */
	refused: number;
	/** Left the community since the 202. */
	notMember: number;
	/** Every field was chosen again later, by a later "set everywhere" or in that community. */
	superseded: number;
}

const Snowflake = z
	.string()
	.regex(/^\d{1,20}$/)
	.transform((value) => BigInt(value));

const ApplyEverywherePayload = z.object({
	requestId: Snowflake,
	userId: Snowflake,
	guildIds: z.array(Snowflake),
	nameplateId: Snowflake.nullable().optional(),
	nameFontId: Snowflake.nullable().optional(),
});

/** The job as a worker payload: ids as decimal strings; an omitted field is absent, a removal is null. */
export function applyEverywhereJobToPayload(job: ApplyEverywhereJob): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		requestId: job.requestId.toString(),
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
	return {requestId: parsed.requestId, userId: parsed.userId, guildIds: parsed.guildIds, choice};
}

/**
 * Queues a "set everywhere" job. The batch lane runs jobs concurrently and redelivers a failed one, so nothing
 * orders two jobs: `recordEverywhereRequest` must have run first, and the job writes only the fields its request
 * is still the latest for (`liveEverywhereChoice`).
 */
export async function enqueueApplyEverywhere(job: ApplyEverywhereJob): Promise<void> {
	const {getWorkerService} = await import('@app/api/middleware/ServiceRegistry');
	await getWorkerService().addJob(APPLY_COSMETICS_EVERYWHERE_TASK, applyEverywhereJobToPayload(job));
}

/**
 * Where the ordering of "set everywhere" is kept: the cache that also holds the member write lock, so every API
 * and worker process sees the same records.
 */
export type EverywhereState = ICacheService;

/**
 * How long a request's records live. A job first delivered or redelivered later than this writes nothing: by
 * then it is stale, and the user can ask again.
 */
export const EVERYWHERE_RECORD_TTL_SECONDS = 24 * 60 * 60;

/** Per field, the id of a "set everywhere" request as a decimal string. */
interface FieldRequestIds {
	nameplate?: string;
	nameFont?: string;
}

type ChoiceField = keyof FieldRequestIds;

const userKey = (userId: bigint) => `cosmetics:everywhere:${userId}`;
const memberKey = (userId: bigint, guildId: bigint) => `cosmetics:everywhere:${userId}:guild:${guildId}`;

function chosenFields(choice: CosmeticsChoice): Array<ChoiceField> {
	const fields: Array<ChoiceField> = [];
	if (choice.nameplateId !== undefined) fields.push('nameplate');
	if (choice.nameFontId !== undefined) fields.push('nameFont');
	return fields;
}

/**
 * Records `requestId` as the latest "set everywhere" request for each field the choice sets, before its job is
 * queued. Under a per-user lock, so of two requests the one recorded last is also the one with the larger id.
 */
export async function recordEverywhereRequest(
	state: EverywhereState,
	userId: bigint,
	requestId: bigint,
	choice: CosmeticsChoice,
): Promise<void> {
	await withRetryingLock(state, `${userKey(userId)}:lock`, async () => {
		const latest = (await state.get<FieldRequestIds>(userKey(userId))) ?? {};
		for (const field of chosenFields(choice)) latest[field] = requestId.toString();
		await state.set(userKey(userId), latest, EVERYWHERE_RECORD_TTL_SECONDS);
	});
}

/**
 * A choice made in one community (the user's own, or a moderator's reset) supersedes, there, every "set
 * everywhere" request recorded so far for the fields it sets. The caller holds the member write lock, which the
 * job also holds while it checks and writes, so the job sees this before it writes or wrote before this.
 */
export async function supersedeEverywhereInGuild(
	state: EverywhereState,
	userId: bigint,
	guildId: bigint,
	fields: {nameplate: boolean; nameFont: boolean},
): Promise<void> {
	const latest = await state.get<FieldRequestIds>(userKey(userId));
	if (!latest) return;
	const overridden = (await state.get<FieldRequestIds>(memberKey(userId, guildId))) ?? {};
	let changed = false;
	for (const field of ['nameplate', 'nameFont'] as const) {
		const id = latest[field];
		if (fields[field] && id !== undefined && overridden[field] !== id) {
			overridden[field] = id;
			changed = true;
		}
	}
	if (changed) await state.set(memberKey(userId, guildId), overridden, EVERYWHERE_RECORD_TTL_SECONDS);
}

/**
 * The part of a job's choice still to write in one community: each field whose latest request is this job's and
 * that no later choice in that community has superseded. Called under the member write lock. Empty when the
 * records have expired, so a very late redelivery writes nothing.
 */
export async function liveEverywhereChoice(
	state: EverywhereState,
	job: ApplyEverywhereJob,
	guildId: bigint,
): Promise<CosmeticsChoice> {
	const requestId = job.requestId.toString();
	const latest = (await state.get<FieldRequestIds>(userKey(job.userId))) ?? {};
	const overridden = (await state.get<FieldRequestIds>(memberKey(job.userId, guildId))) ?? {};
	const live = (field: ChoiceField) => latest[field] === requestId && overridden[field] !== requestId;
	const choice: CosmeticsChoice = {};
	if (job.choice.nameplateId !== undefined && live('nameplate')) choice.nameplateId = job.choice.nameplateId;
	if (job.choice.nameFontId !== undefined && live('nameFont')) choice.nameFontId = job.choice.nameFontId;
	return choice;
}
