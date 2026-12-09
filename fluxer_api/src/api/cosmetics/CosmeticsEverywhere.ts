// SPDX-License-Identifier: AGPL-3.0-or-later

import {withRetryingLock} from '@app/api/channel/utils/RetryingLock';
import type {CosmeticsChoice} from '@app/api/cosmetics/WearCheck';
import {PERSONAL_NAMEPLATES_CEILING} from '@fluxer/constants/src/CosmeticsConstants';
import type {ICacheService} from '@pkgs/cache/src/ICacheService';
import {z} from 'zod';

/** The worker task that writes a "set everywhere" choice to each community. */
export const APPLY_COSMETICS_EVERYWHERE_TASK = 'applyCosmeticsEverywhere';

/** Member writes in flight inside one job. */
export const EVERYWHERE_CONCURRENCY = 10;

/**
 * What a "set everywhere" job wears: the choice with the personal banner named by its **slot**, never its id, since
 * the job also carries the user id (personal banners spec 5.3, Amended; lesson b). The job reads the id from the
 * user's slot row when it runs. An omitted field is unchanged, null takes the item off.
 */
export interface EverywhereChoice {
	nameplateId?: bigint | null;
	nameFontId?: bigint | null;
	personalSlot?: number | null;
	/** A flag banner code, or null to take it off (flag banners). */
	flag?: string | null;
	/** A preset banner code, or null to take it off (preset name banners). */
	preset?: string | null;
}

/**
 * What a job's payload carries of the choice: as `EverywhereChoice`, except that the flag banner and the preset banner
 * are only marked (`flag: true`, `preset: true`). The codes themselves stay in the request's record
 * (`recordEverywhereRequest`), so no job payload (which also carries the user id, and is logged when it cannot be
 * queued) pairs a user with a flag or a preset.
 */
export type EverywhereJobChoice = Omit<EverywhereChoice, 'flag' | 'preset'> & {flag?: true; preset?: true};

/**
 * A "set everywhere" job: the communities counted when the request was answered (never one joined later), and
 * the choice, whose omitted fields stay omitted.
 */
export interface ApplyEverywhereJob {
	/** A snowflake taken when the request was answered: a later request has a larger id. */
	requestId: bigint;
	userId: bigint;
	guildIds: Array<bigint>;
	choice: EverywhereJobChoice;
}

/** What one community's write did. Only `applied` dispatched a `GUILD_MEMBER_UPDATE`. */
export type EverywhereWriteOutcome = 'applied' | 'unchanged' | 'refused' | 'not_member' | 'superseded';

export interface ApplyEverywhereResult {
	applied: number;
	unchanged: number;
	/**
	 * The wear check failed when the job ran: a source left, a banner deleted or blocked since the 202, or the
	 * personal slot no longer active.
	 */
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
	personalSlot: z
		.number()
		.int()
		.min(0)
		.max(PERSONAL_NAMEPLATES_CEILING - 1)
		.nullable()
		.optional(),
	flag: z.literal(true).optional(),
	preset: z.literal(true).optional(),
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
	if (job.choice.personalSlot !== undefined) payload.personalSlot = job.choice.personalSlot;
	if (job.choice.flag) payload.flag = true;
	if (job.choice.preset) payload.preset = true;
	return payload;
}

export function parseApplyEverywhereJob(payload: unknown): ApplyEverywhereJob {
	const parsed = ApplyEverywherePayload.parse(payload);
	const choice: EverywhereJobChoice = {};
	if (parsed.nameplateId !== undefined) choice.nameplateId = parsed.nameplateId;
	if (parsed.nameFontId !== undefined) choice.nameFontId = parsed.nameFontId;
	if (parsed.personalSlot !== undefined) choice.personalSlot = parsed.personalSlot;
	if (parsed.flag) choice.flag = true;
	if (parsed.preset) choice.preset = true;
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

/**
 * Per field, the id of a "set everywhere" request as a decimal string. `flagValue` is the flag banner code (or null)
 * the request named in `flag` chose, and `presetValue` the preset banner code (or null) the request named in `preset`
 * chose: each written with its id, under the same lock, so it belongs to that request.
 */
interface FieldRequestIds {
	nameplate?: string;
	nameFont?: string;
	personal?: string;
	flag?: string;
	flagValue?: string | null;
	preset?: string;
	presetValue?: string | null;
}

/** Which fields a write in one community sets, as `supersedeEverywhereInGuild` reads them. */
export interface ChosenFields {
	nameplate: boolean;
	nameFont: boolean;
	personal: boolean;
	flag: boolean;
	preset: boolean;
}

type ChoiceField = 'nameplate' | 'nameFont' | 'personal' | 'flag' | 'preset';

/** The fields either form of a choice sets. */
type AnyChoice = EverywhereChoice | EverywhereJobChoice;

const userKey = (userId: bigint) => `cosmetics:everywhere:${userId}`;
const memberKey = (userId: bigint, guildId: bigint) => `cosmetics:everywhere:${userId}:guild:${guildId}`;

function chosenFields(choice: AnyChoice): Array<ChoiceField> {
	const fields: Array<ChoiceField> = [];
	if (choice.nameplateId !== undefined) fields.push('nameplate');
	if (choice.nameFontId !== undefined) fields.push('nameFont');
	if (choice.personalSlot !== undefined) fields.push('personal');
	if (choice.flag !== undefined) fields.push('flag');
	if (choice.preset !== undefined) fields.push('preset');
	return fields;
}

/** Whether a choice sets any field at all. */
export function everywhereChoiceChanges(choice: AnyChoice): boolean {
	return chosenFields(choice).length > 0;
}

/**
 * The fields a choice made in one community sets. A preset banner code sets the flag too (it takes the flag off,
 * preset banners spec 4.3), so an earlier "set everywhere" of a flag does not put one back over it there; and a flag
 * code sets the preset, for the same reason.
 */
export function fieldsOfChoice(choice: CosmeticsChoice): ChosenFields {
	return {
		nameplate: choice.nameplateId !== undefined,
		nameFont: choice.nameFontId !== undefined,
		personal: choice.personalNameplateId !== undefined,
		flag: choice.flag !== undefined || choice.preset != null,
		preset: choice.preset !== undefined || choice.flag != null,
	};
}

/**
 * Records `requestId` as the latest "set everywhere" request for each field the choice sets, before its job is
 * queued. Under a per-user lock, so of two requests the one recorded last is also the one with the larger id. A
 * preset code is recorded as the latest for the flag too, and a flag code for the preset (preset banners spec 4.3):
 * the code takes the other off, so an earlier request's job, run late, cannot put the other back on.
 */
export async function recordEverywhereRequest(
	state: EverywhereState,
	userId: bigint,
	requestId: bigint,
	choice: EverywhereChoice,
): Promise<void> {
	await withRetryingLock(state, `${userKey(userId)}:lock`, async () => {
		const latest = (await state.get<FieldRequestIds>(userKey(userId))) ?? {};
		const fields = chosenFields(choice);
		if (choice.preset != null && !fields.includes('flag')) fields.push('flag');
		if (choice.flag != null && !fields.includes('preset')) fields.push('preset');
		for (const field of fields) latest[field] = requestId.toString();
		if (choice.flag !== undefined) latest.flagValue = choice.flag;
		if (choice.preset !== undefined) latest.presetValue = choice.preset;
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
	fields: ChosenFields,
): Promise<void> {
	const latest = await state.get<FieldRequestIds>(userKey(userId));
	if (!latest) return;
	const overridden = (await state.get<FieldRequestIds>(memberKey(userId, guildId))) ?? {};
	let changed = false;
	for (const field of ['nameplate', 'nameFont', 'personal', 'flag', 'preset'] as const) {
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
): Promise<EverywhereChoice> {
	const requestId = job.requestId.toString();
	const latest = (await state.get<FieldRequestIds>(userKey(job.userId))) ?? {};
	const overridden = (await state.get<FieldRequestIds>(memberKey(job.userId, guildId))) ?? {};
	const live = (field: ChoiceField) => latest[field] === requestId && overridden[field] !== requestId;
	const choice: EverywhereChoice = {};
	if (job.choice.nameplateId !== undefined && live('nameplate')) choice.nameplateId = job.choice.nameplateId;
	if (job.choice.nameFontId !== undefined && live('nameFont')) choice.nameFontId = job.choice.nameFontId;
	if (job.choice.personalSlot !== undefined && live('personal')) choice.personalSlot = job.choice.personalSlot;
	if (job.choice.flag && live('flag') && latest.flagValue !== undefined) choice.flag = latest.flagValue;
	if (job.choice.preset && live('preset') && latest.presetValue !== undefined) choice.preset = latest.presetValue;
	return choice;
}
