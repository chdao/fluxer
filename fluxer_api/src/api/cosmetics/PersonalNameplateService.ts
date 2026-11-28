// SPDX-License-Identifier: AGPL-3.0-or-later

import type {UserID} from '@app/api/BrandedTypes';
import {
	CLEAR_NAMEPLATE_WEARERS_TASK,
	clearJobToPayload,
	type PersonalClearJob,
} from '@app/api/cosmetics/CosmeticsCleanup';
import {withCosmeticsLock} from '@app/api/cosmetics/CosmeticsService';
import {userMayWearCosmetics} from '@app/api/cosmetics/MemberCosmeticsView';
import type {NameplateImageService, PreparedNameplate} from '@app/api/cosmetics/NameplateImageService';
import type {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {personalNameplateLimit} from '@app/api/cosmetics/PersonalNameplateAvailability';
import {forgetPersonalById, primePersonalById} from '@app/api/cosmetics/PersonalNameplateCache';
import type {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {PersonalLedger, type PersonalLedgerEntry, type PersonalRetirement} from '@app/api/cosmetics/PersonalRetirement';
import type {NameplateByIdRow, UserNameplateRow} from '@app/api/database/types/CosmeticsTypes';
import type {GuildMemberRoleWriteLocks} from '@app/api/guild/services/member/GuildMemberRoleWriteLock';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import {Logger} from '@app/api/Logger';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {resolveLimitSafe} from '@app/api/limits/LimitConfigUtils';
import {createLimitMatchContext} from '@app/api/limits/LimitMatchContextBuilder';
import type {User} from '@app/api/models/User';
import {NAMEPLATE_UPLOAD_MAX_SIZE, PERSONAL_SCOPE} from '@fluxer/constants/src/CosmeticsConstants';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {ServiceUnavailableError} from '@fluxer/errors/src/domains/core/ServiceUnavailableError';
import {MaxPersonalNameplatesError} from '@fluxer/errors/src/domains/cosmetics/MaxPersonalNameplatesError';
import {UnknownNameplateError} from '@fluxer/errors/src/domains/cosmetics/UnknownNameplateError';
import type {
	PersonalNameplateListResponse,
	PersonalNameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';

/** The personal banner jobs; the worker runs them as clearing jobs (`CosmeticsCleanup`). */
export type PersonalNameplateJob = PersonalClearJob;

/** How long an upload into a slot still being deleted is asked to wait, as the encoder's own 503 does. */
const DELETING_RETRY_AFTER_SECONDS = 5;

export interface PersonalNameplateServiceDeps {
	slots: PersonalNameplateRepository;
	nameplates: Pick<NameplateRepository, 'getById' | 'createPersonalById' | 'setPersonalById'>;
	images: Pick<NameplateImageService, 'prepare' | 'upload'>;
	snowflakes: Pick<ISnowflakeService, 'generate'>;
	limitConfigService: Pick<LimitConfigService, 'getConfigSnapshot'>;
	/** The per-user slot lock `cosmetics:personal:{userId}`: held for slot reads and writes, never an encode. */
	locks: GuildMemberRoleWriteLocks;
	retirement: PersonalRetirement;
	/** A banner's wearer count, as the community list counts it (cached per process). */
	countWearers(nameplateId: bigint): Promise<number>;
	/** Queues a personal job on the clearing task; the ledger entry is written first. */
	queueJob(job: PersonalNameplateJob): Promise<void>;
}

/** Queues a personal job on the clearing task, with no delay and no job key (every job is idempotent). */
export async function enqueuePersonalJob(job: PersonalNameplateJob): Promise<void> {
	const {getWorkerService} = await import('@app/api/middleware/ServiceRegistry');
	await getWorkerService().addJob(CLEAR_NAMEPLATE_WEARERS_TASK, clearJobToPayload(job));
}

/** Where an upload goes: a slot reused with its id, or a new slot with a new id. */
type UploadTarget = {kind: 'reuse'; row: UserNameplateRow} | {kind: 'new'; slot: number};

/**
 * Personal name banners (personal banners spec 5.1, 5.2, 5.7): each user's own banners, in slots
 * `0..max_personal_nameplates`. A slot's id is a snowflake taken when the slot is first used and kept for the life of
 * the account; replacing the picture keeps the id and changes the digest. Routes name the slot, never the id.
 *
 * No personal picture is deleted here: every picture that stops being current (replaced, deleted, a discarded
 * upload, a failed row write) goes into the retired set, which only the checked cron deletes from (lesson a).
 */
export class PersonalNameplateService {
	constructor(private readonly deps: PersonalNameplateServiceDeps) {}

	/** `GET /users/@me/nameplates`: the caller's banners in slot order (empty and deleting slots left out). */
	async list(user: User): Promise<PersonalNameplateListResponse> {
		const rows = (await this.deps.slots.listSlots(user.id)).filter(isActive);
		const counts = await Promise.all(rows.map((row) => this.deps.countWearers(row.nameplate_id)));
		return {
			nameplates: rows.map((row, index) => toResponse(row, counts[index] ?? 0)),
			limits: {
				max_personal_nameplates: personalNameplateLimit(user, this.snapshot()),
				upload_max_bytes: this.uploadMaxBytes(user),
			},
		};
	}

	/**
	 * `POST /users/@me/nameplates`: fills the lowest free slot below the caller's limit (an empty one keeps its id),
	 * else `MAX_PERSONAL_NAMEPLATES`. A free slot still being deleted is a 503 with `Retry-After`. Checked before
	 * the encode (so a refused upload costs no encode slot) and again under the slot lock.
	 */
	async upload(user: User, image: string): Promise<PersonalNameplateResponse> {
		const limit = this.requireUploadAllowed(user);
		// Before the encode: a full set of slots is refused without decoding anything.
		chooseUploadTarget(await this.deps.slots.listSlots(user.id), limit);
		const prepared = await this.prepare(user, image);
		return this.withSlotLock(user.id, async () => {
			const target = chooseUploadTarget(await this.deps.slots.listSlots(user.id), limit);
			const now = new Date();
			const nameplateId = target.kind === 'reuse' ? target.row.nameplate_id : await this.deps.snowflakes.generate();
			const row: UserNameplateRow = {
				user_id: user.id,
				nameplate_id: nameplateId,
				slot: target.kind === 'reuse' ? target.row.slot : target.slot,
				hash: prepared.hash,
				animated: prepared.animated,
				size_bytes: prepared.sizeBytes,
				created_at: target.kind === 'reuse' ? target.row.created_at : now,
				updated_at: now,
				state: 'active',
				version: target.kind === 'reuse' ? target.row.version + 1 : 1,
			};
			await this.store(row, prepared, null, true);
			// An emptied slot had its wearers cleared before it was emptied: nobody wears the reused id yet.
			return toResponse(row, 0);
		});
	}

	/**
	 * `PUT /users/@me/nameplates/{slot}`: a new picture for the caller's active slot, same id. The picture current
	 * when the row is written is retired (of racing replaces the last write wins and every other picture is retired),
	 * and a `personal_replaced` job re-sends the member updates where it is worn.
	 */
	async replace(user: User, slot: number, image: string): Promise<PersonalNameplateResponse> {
		const limit = this.requireUploadAllowed(user);
		// Before the encode: replacing nothing is refused without decoding anything.
		requireActive(await this.deps.slots.getSlot(user.id, slot));
		// A slot the limit no longer reaches is not shown (resolve), so it takes no new picture either.
		if (slot >= limit) throw new MissingPermissionsError();
		const prepared = await this.prepare(user, image);
		let ledgerAt: number | undefined;
		const row = await this.withSlotLock(user.id, async () => {
			const current = requireActive(await this.deps.slots.getSlot(user.id, slot));
			// A by-id row left naming another picture than the slot (a by-id write that failed) is retired with it.
			const byIdHash = (await this.deps.nameplates.getById(current.nameplate_id))?.hash ?? null;
			const next: UserNameplateRow = {
				...current,
				hash: prepared.hash,
				animated: prepared.animated,
				size_bytes: prepared.sizeBytes,
				updated_at: new Date(),
				version: current.version + 1,
			};
			// Ledgered before the old picture can be retired: whatever fails after this, a replace job exists to move
			// viewers off it (an extra job after a failed write is harmless, every job is idempotent).
			ledgerAt = await this.deps.retirement.ledgerAdd(PersonalLedger.replaced(next.nameplate_id));
			await this.store(next, prepared, current.hash);
			if (byIdHash != null && byIdHash !== current.hash && byIdHash !== prepared.hash) {
				await this.deps.retirement.retirePicture(next.nameplate_id, byIdHash);
			}
			return next;
		});
		await this.deps.retirement.markSettle(row.nameplate_id);
		await this.deps.queueJob({kind: 'personal_replaced', nameplateId: row.nameplate_id, ledgerAt});
		return toResponse(row, await this.deps.countWearers(row.nameplate_id));
	}

	/**
	 * `DELETE /users/@me/nameplates/{slot}`: always allowed (taking things off is). The slot becomes `deleting` and the
	 * banner unavailable, so it is in no new payload; the `personal_deleted` job (Task 9) clears every wearer, retires
	 * the picture and empties the slot, keeping its id. Deleting a slot already being deleted queues the job again.
	 */
	async delete(userId: UserID, slot: number): Promise<void> {
		const row = await this.withSlotLock(userId, async () => {
			const current = await this.deps.slots.getSlot(userId, slot);
			if (!current || current.state === 'empty' || current.hash == null) throw new UnknownNameplateError();
			if (current.state === 'deleting') return current;
			const next: UserNameplateRow = {
				...current,
				state: 'deleting',
				updated_at: new Date(),
				version: current.version + 1,
			};
			await this.deps.slots.upsertSlot(next);
			await this.deps.nameplates.setPersonalById(next.nameplate_id, {
				hash: current.hash,
				animated: current.animated,
				available: false,
			});
			forgetPersonalById(next.nameplate_id);
			return next;
		});
		await this.queue(PersonalLedger.deleted(row.nameplate_id), {
			kind: 'personal_deleted',
			nameplateId: row.nameplate_id,
		});
	}

	/**
	 * Account deletion: every slot's banner unavailable and its picture retired, then the slot rows deleted. No job:
	 * the account's memberships, and so its wearer rows' members, are already gone. The by-id rows stay unavailable,
	 * so a community's block of an id keeps naming something that can never be worn again.
	 */
	async deleteAllForAccount(userId: UserID): Promise<void> {
		await this.withSlotLock(userId, async () => {
			for (const row of await this.deps.slots.listSlots(userId)) {
				const byId = await this.deps.nameplates.getById(row.nameplate_id);
				if (byId?.hash != null) {
					await this.deps.nameplates.setPersonalById(row.nameplate_id, {
						hash: byId.hash,
						animated: byId.animated,
						available: false,
					});
				}
				forgetPersonalById(row.nameplate_id);
				if (row.hash != null) await this.deps.retirement.retirePicture(row.nameplate_id, row.hash);
				// An emptied slot's picture was retired when it was emptied; otherwise the by-id row may name another.
				if (row.state !== 'empty' && byId?.hash != null && byId.hash !== row.hash) {
					await this.deps.retirement.retirePicture(row.nameplate_id, byId.hash);
				}
			}
			await this.deps.slots.deleteAllSlots(userId);
		});
	}

	/**
	 * Stores the picture and writes the slot and by-id rows, under the slot lock. The picture the slot held
	 * (`previousHash`) is retired once the rows name the new one. If the storage upload or a row write fails, the new
	 * picture is retired instead (and the previous one too once the slot row no longer names it), and the error
	 * propagates. Over-retiring is safe: the cron deletes nothing a row still names.
	 *
	 * An upload (`register`) first writes the by-id row, unavailable, so no slot row ever names an id that has no
	 * by-id row: the cron finds a picture's owner (and so its slot and lock) through that row, and the delete job finds
	 * the slot through it. An id with no by-id row is then one no slot names, and is never used again (a new slot
	 * takes a new id), which is what lets the cron delete its pictures unchecked.
	 */
	private async store(
		row: UserNameplateRow,
		prepared: PreparedNameplate,
		previousHash: string | null,
		register = false,
	): Promise<void> {
		const byId: NameplateByIdRow = {
			nameplate_id: row.nameplate_id,
			guild_id: PERSONAL_SCOPE,
			owner_id: row.user_id,
			slot: row.slot,
			hash: prepared.hash,
			animated: prepared.animated,
			available: true,
		};
		let slotWritten = false;
		try {
			// Inside the try: a PUT that stored the object and then failed (a timeout) still has its key retired.
			await this.deps.images.upload(row.nameplate_id, prepared);
			if (register) await this.writeById({...byId, available: false});
			await this.deps.slots.upsertSlot(row);
			slotWritten = true;
			await this.writeById(byId);
		} catch (error) {
			// The banner id only: a log line never pairs a user with their banner (lesson b).
			Logger.error(
				{error, nameplateId: row.nameplate_id.toString()},
				'Failed to write a personal banner; retiring its new picture',
			);
			if (prepared.hash !== previousHash) {
				await this.deps.retirement.retirePicture(row.nameplate_id, prepared.hash).catch(() => {});
				// The slot row names the new picture but the by-id row may still name the old one, which the next
				// replace would not retire (it retires the slot row's). Retire it now; the cron keeps a named one.
				if (slotWritten && previousHash != null) {
					await this.deps.retirement.retirePicture(row.nameplate_id, previousHash).catch(() => {});
				}
			}
			throw error;
		}
		primePersonalById(byId);
		if (previousHash != null && previousHash !== prepared.hash) {
			await this.deps.retirement.retirePicture(row.nameplate_id, previousHash);
		}
	}

	/** Writes a personal by-id row: its picture and availability if it exists, else the whole row. */
	private async writeById(byId: NameplateByIdRow): Promise<void> {
		const updated = await this.deps.nameplates.setPersonalById(byId.nameplate_id, {
			hash: byId.hash,
			animated: byId.animated,
			available: byId.available,
		});
		if (!updated) await this.deps.nameplates.createPersonalById(byId);
	}

	/** Writes the ledger entry, then queues the job; the cron queues it again if it is lost. */
	private async queue(entry: PersonalLedgerEntry, job: PersonalNameplateJob): Promise<void> {
		const ledgerAt = await this.deps.retirement.ledgerAdd(entry);
		await this.deps.queueJob({...job, ledgerAt});
	}

	/**
	 * Upload and replace, in this order: `feature_member_cosmetics`, the trait `no_personal_nameplates`, and a
	 * `max_personal_nameplates` of at least 1, each else `MISSING_PERMISSIONS`. Returns the limit.
	 */
	private requireUploadAllowed(user: User): number {
		if (!userMayWearCosmetics(user)) throw new MissingPermissionsError();
		// A limit rule with filters only ever raises a value, so stopping one user is this trait (plan Decision 7).
		if (user.traits.has(UserTraits.NO_PERSONAL_NAMEPLATES)) throw new MissingPermissionsError();
		const limit = personalNameplateLimit(user, this.snapshot());
		if (limit < 1) throw new MissingPermissionsError();
		return limit;
	}

	/** The banner pipeline, outside the slot lock, in the encoder slots community uploads use. */
	private prepare(user: User, image: string): Promise<PreparedNameplate> {
		return this.deps.images.prepare(image, this.uploadMaxBytes(user), {
			userId: user.id,
			surface: 'personal_nameplate',
		});
	}

	/** `nameplate_upload_max_size` resolved for the user (its scope is `both`; spec 5.2). */
	private uploadMaxBytes(user: User): number {
		return Math.floor(
			resolveLimitSafe(
				this.snapshot(),
				createLimitMatchContext({user}),
				'nameplate_upload_max_size',
				NAMEPLATE_UPLOAD_MAX_SIZE,
			),
		);
	}

	private snapshot() {
		return this.deps.limitConfigService.getConfigSnapshot();
	}

	private withSlotLock<T>(userId: UserID, fn: () => Promise<T>): Promise<T> {
		return withCosmeticsLock(this.deps.locks, `cosmetics:personal:${userId}`, fn);
	}
}

function isActive(row: UserNameplateRow): boolean {
	return row.state === 'active' && row.hash != null;
}

function requireActive(row: UserNameplateRow | null): UserNameplateRow & {hash: string} {
	if (!row || !isActive(row)) throw new UnknownNameplateError();
	return row as UserNameplateRow & {hash: string};
}

/**
 * The slot an upload goes to: the lowest slot below `limit` that is empty (its id reused) or never used (a new id).
 * None free: a slot below the limit still being deleted answers 503 (it is free once its job finishes), else
 * `MAX_PERSONAL_NAMEPLATES`.
 */
function chooseUploadTarget(rows: ReadonlyArray<UserNameplateRow>, limit: number): UploadTarget {
	const bySlot = new Map(rows.map((row) => [row.slot, row]));
	let deleting = false;
	for (let slot = 0; slot < limit; slot++) {
		const row = bySlot.get(slot);
		if (!row) return {kind: 'new', slot};
		if (row.state === 'empty') return {kind: 'reuse', row};
		if (row.state === 'deleting') deleting = true;
	}
	if (deleting) {
		throw new ServiceUnavailableError({headers: {'Retry-After': String(DELETING_RETRY_AFTER_SECONDS)}});
	}
	throw new MaxPersonalNameplatesError(limit);
}

function toResponse(row: UserNameplateRow, wornInCount: number): PersonalNameplateResponse {
	return {
		id: row.nameplate_id.toString(),
		asset: row.hash ?? '',
		animated: row.animated,
		slot: row.slot,
		worn_in_count: wornInCount,
	};
}
