// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Community tags (charles/fluxer-native#1530): a community's short tag and badge, and the one tag each user may wear.
 * Wire contract: `packages/constants/fixtures/guild_tags/README.md`; docs page `http-api/guild-tags`.
 *
 * Storage: the tag on the community's `guilds` row; a user's choice in `user_guild_tags` with the wearer index
 * `guild_tag_wearers`, written in one batch (`GuildTagRepository`). Every write of a user's choice holds that user's
 * lock, so a wear, a leave walk and an admin clear never interleave.
 *
 * Logging: nothing here logs a user id together with a community id. Failures are logged with the community only or
 * with nothing at all; the community's own audit log records tag edits as `GUILD_UPDATE`.
 */

import type {EmojiID, GuildID, InviteCode, UserID} from '@app/api/BrandedTypes';
import {createEmojiID, createGuildID, createInviteCode, createUserID} from '@app/api/BrandedTypes';
import {withCosmeticsLock} from '@app/api/cosmetics/CosmeticsService';
import type {GuildAuditLogService} from '@app/api/guild/GuildAuditLogService';
import {mapGuildToGuildResponse} from '@app/api/guild/GuildModel';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {GuildMemberRoleWriteLocks} from '@app/api/guild/services/member/GuildMemberRoleWriteLock';
import {userMayWearGuildTag} from '@app/api/guild_tag/GuildTagAvailability';
import {type GuildTagLedger, reconcileEntry, tagGoneEntry} from '@app/api/guild_tag/GuildTagLedger';
import {
	mapGuildTagBadge,
	mapGuildTagCard,
	mapGuildTagToResponse,
	mapUserGuildTag,
} from '@app/api/guild_tag/GuildTagMappers';
import {type GuildTagRepository, isGuildUnavailable} from '@app/api/guild_tag/GuildTagRepository';
import type {UserGuildTagRow} from '@app/api/database/types/GuildTagTypes';
import {forgetGuildTag, forgetWornGuild} from '@app/api/guild_tag/GuildTagResolver';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {UserCacheService} from '@app/api/infrastructure/UserCacheService';
import type {InviteRepository} from '@app/api/invite/InviteRepository';
import {Logger} from '@app/api/Logger';
import type {Guild, GuildTagRecord} from '@app/api/models/Guild';
import {guildTagToRow} from '@app/api/models/Guild';
import type {User} from '@app/api/models/User';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {propagatePartialUserChange} from '@app/api/user/services/PartialUserChangePropagation';
import {dispatchUserUpdate} from '@app/api/user/UserMappers';
import {requirePermission} from '@app/api/utils/PermissionUtils';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {GUILD_TAG_BATCH, GUILD_TAG_EDITS, validateGuildTagText} from '@fluxer/constants/src/GuildTagConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {RateLimitError} from '@fluxer/errors/src/domains/core/RateLimitError';
import {UnknownGuildError} from '@fluxer/errors/src/domains/guild/UnknownGuildError';
import type {
	GuildTagCardResponse,
	GuildTagResponse,
	GuildTagSetRequest,
	GuildTagWearResponse,
	UserGuildTagResponse,
} from '@fluxer/schema/src/domains/guild/GuildTagSchemas';
import {isValidSingleUnicodeEmoji} from '@fluxer/schema/src/primitives/EmojiValidators';
import type {IRateLimitService} from '@pkgs/rate_limit/src/IRateLimitService';

export const CLEAR_GUILD_TAG_WEARERS_TASK = 'clearGuildTagWearers';

/**
 * A clearing job (worker task `clearGuildTagWearers`):
 * - `tag_gone`: the community removed its tag or was deleted; every wearer in its index is cleared. On the ledger.
 * - `wearer_left`: a member who wears the community's tag left or was removed; cleared unless a member again.
 * - `reconcile`: every wearer of the community who is no longer a member (or wears an older generation of its tag)
 *   is cleared. On the ledger: the repair for a lost `wearer_left`, and the cron's periodic pass.
 */
export type GuildTagJob =
	| {kind: 'tag_gone'; guildId: bigint; ledgerAt?: number}
	| {kind: 'reconcile'; guildId: bigint; ledgerAt?: number}
	| {kind: 'wearer_left'; guildId: bigint; userId: bigint};

/** What a walk did with one wearer-index row. */
type WalkOutcome = 'cleared' | 'kept' | 'not_wearing';

export interface GuildTagJobResult {
	pages: number;
	cleared: number;
}

export interface GuildTagServiceDeps {
	guilds: Pick<GuildRepository, 'findUnique' | 'upsertPartial' | 'getMember' | 'getEmoji'>;
	invites: Pick<InviteRepository, 'findUnique'>;
	users: Pick<UserRepository, 'findUnique' | 'getUserGuildIds'>;
	tags: GuildTagRepository;
	gateway: IGatewayService;
	userCacheService: UserCacheService;
	auditLog: Pick<GuildAuditLogService, 'record' | 'computeChanges'>;
	rateLimit: Pick<IRateLimitService, 'checkLimit'>;
	locks: GuildMemberRoleWriteLocks;
	ledger: Pick<GuildTagLedger, 'add' | 'done' | 'addIfAbsent' | 'markTagged' | 'unmarkTagged'>;
	queueJob(job: GuildTagJob): Promise<void>;
}

/** The audit form of a tag: flat scalar keys, so a `GUILD_UPDATE` entry lists just what changed. */
function auditFields(tag: GuildTagRecord | null): Record<string, string | null> {
	return {
		tag_text: tag?.text ?? null,
		tag_badge_emoji_id: tag?.badgeEmojiId?.toString() ?? null,
		tag_badge_emoji_name: tag?.badgeEmojiName ?? null,
		tag_invite_code: tag?.inviteCode ?? null,
	};
}

function sameTag(left: GuildTagRecord | null, right: GuildTagRecord | null): boolean {
	return (
		JSON.stringify(auditFields(left)) === JSON.stringify(auditFields(right)) &&
		(left?.badgeAnimated ?? false) === (right?.badgeAnimated ?? false)
	);
}

/** The `GUILD_TAG_UPDATE` payload: what wearers show, never the invite. */
function tagUpdatePayload(guildId: GuildID, tag: GuildTagRecord | null): Record<string, unknown> {
	return {guild_id: guildId.toString(), tag: tag ? {text: tag.text, badge: mapGuildTagBadge(tag)} : null};
}

let lastGeneration = 0n;

/** A new tag generation: the time in milliseconds, above every one this process made before. */
function newGeneration(): bigint {
	const now = BigInt(Date.now());
	lastGeneration = now > lastGeneration ? now : lastGeneration + 1n;
	return lastGeneration;
}

function userLockKey(userId: UserID): string {
	return `guild_tag:user:${userId}`;
}

export class GuildTagService {
	constructor(private readonly deps: GuildTagServiceDeps) {}

	/** `PUT /guilds/{g}/tag`: validates and stores the community's whole tag. Needs `MANAGE_GUILD`. */
	async setGuildTag(params: {
		userId: UserID;
		guildId: GuildID;
		body: GuildTagSetRequest;
		auditLogReason?: string | null;
	}): Promise<GuildTagResponse> {
		const {userId, guildId, body} = params;
		await this.requireManageGuild(userId, guildId);
		const guild = await this.deps.guilds.findUnique(guildId);
		if (!guild) throw new UnknownGuildError();
		const validated = await this.validate(guildId, body);
		// An edit keeps the generation (its wearers keep it); a tag set from none starts a new one, so wearers of a
		// removed tag never wear the new one without choosing it.
		const next: GuildTagRecord = {...validated, generation: guild.tag?.generation ?? newGeneration()};
		if (sameTag(guild.tag, next)) return mapGuildTagToResponse(next)!;
		await this.takeEdit(guildId);
		const updated = await this.writeTag(guild, next);
		if (!guild.tag) await this.markTagged(guildId);
		await this.announce(updated);
		await this.audit(guildId, userId, guild.tag, next, params.auditLogReason);
		return mapGuildTagToResponse(next)!;
	}

	/** `DELETE /guilds/{g}/tag`: removes the tag (nothing happens when there is none). Needs `MANAGE_GUILD`. */
	async deleteGuildTag(params: {userId: UserID; guildId: GuildID; auditLogReason?: string | null}): Promise<void> {
		const {userId, guildId} = params;
		await this.requireManageGuild(userId, guildId);
		const guild = await this.deps.guilds.findUnique(guildId);
		if (!guild) throw new UnknownGuildError();
		if (!guild.tag) return;
		await this.takeEdit(guildId);
		await this.removeTag(guild);
		await this.audit(guildId, userId, guild.tag, null, params.auditLogReason);
	}

	/**
	 * Removes a community's tag (a member's `DELETE`, or an admin): the walk is recorded on the ledger before the row is
	 * written, then queued, then the community is told. Its wearers show no tag from now on (the resolver finds none),
	 * and the walk clears their choices.
	 */
	async removeTag(guild: Guild): Promise<void> {
		const ledgerAt = await this.deps.ledger.add(tagGoneEntry(guild.id));
		const updated = await this.writeTag(guild, null);
		await this.deps.ledger.unmarkTagged(guild.id).catch((error: unknown) => {
			Logger.error({error, guildId: guild.id.toString()}, 'Failed to take a community off the tagged set');
		});
		try {
			await this.deps.queueJob({kind: 'tag_gone', guildId: guild.id, ledgerAt});
		} catch (error) {
			Logger.error(
				{error, guildId: guild.id.toString()},
				'Failed to queue the community tag removal walk; the ledger queues it again',
			);
		}
		await this.announce(updated);
	}

	/** `PUT /users/@me/guild-tag`: puts on a community's tag, or takes it off with `null`. */
	async wear(user: User, guildId: GuildID | null): Promise<GuildTagWearResponse> {
		if (guildId === null) {
			await this.clearWorn(user.id, () => true);
			return {tag: null};
		}
		if (!userMayWearGuildTag(user)) throw new MissingPermissionsError();
		const member = await this.deps.guilds.getMember(guildId, user.id);
		if (!member) throw new UnknownGuildError();
		const guild = await this.deps.guilds.findUnique(guildId);
		if (!guild) throw new UnknownGuildError();
		if (!guild.tag) throw InputValidationError.fromCode('guild_id', ValidationErrorCodes.INVALID_FORMAT);
		const generation = guild.tag.generation;
		const changed = await withCosmeticsLock(this.deps.locks, userLockKey(user.id), async () => {
			const current = await this.deps.tags.getWorn(user.id);
			if (current?.guild_id === guildId && (current.tag_generation ?? 0n) === generation) return false;
			await this.deps.tags.wear(user.id, guildId, generation, current?.guild_id ?? null, new Date());
			forgetWornGuild(user.id);
			return true;
		});
		// A leave that ran between the membership check and the write found nothing to clear: check once more.
		if (changed && !(await this.deps.guilds.getMember(guildId, user.id))) {
			await this.clearWorn(user.id, (worn) => worn.guild_id === guildId);
			throw new UnknownGuildError();
		}
		if (changed) await this.propagateChoice(user);
		return {tag: mapUserGuildTag(guildId, guild.tag)};
	}

	/** `GET /users/@me/guild-tag`: the tag worn now, read from storage (no cache). */
	async getWorn(userId: UserID): Promise<GuildTagWearResponse> {
		return {tag: await this.readWornFresh(userId)};
	}

	/** `GET /guild-tags/{g}`: the tag card, or `UNKNOWN_GUILD` both for no such community and for one without a tag. */
	async getCard(guildId: GuildID): Promise<GuildTagCardResponse> {
		const guild = await this.deps.guilds.findUnique(guildId);
		// Withheld like other public guild data while the community is unavailable (an enforcement): the same 404.
		if (!guild?.tag || isGuildUnavailable(guild.features)) throw new UnknownGuildError();
		return mapGuildTagCard(guild, guild.tag);
	}

	/**
	 * Takes the user's tag off when `matches` the community they wear (an admin clear, a leave walk, their own
	 * `null`), under their lock, and tells them and those who see them. Answers whether one was taken off.
	 */
	async clearWorn(userId: UserID, matches: (worn: UserGuildTagRow) => boolean): Promise<boolean> {
		return (await this.clearMatching(userId, matches)).outcome === 'cleared';
	}

	/**
	 * `clearWorn`, answering what it found: `cleared`, `kept` (a choice that does not match), or `not_wearing` (no
	 * choice). `kept` also hands back the choice.
	 */
	private async clearMatching(
		userId: UserID,
		matches: (worn: UserGuildTagRow) => boolean,
	): Promise<{outcome: WalkOutcome; worn: UserGuildTagRow | null}> {
		const found = await withCosmeticsLock(this.deps.locks, userLockKey(userId), async () => {
			const current = await this.deps.tags.getWorn(userId);
			if (!current) return {outcome: 'not_wearing' as const, worn: null};
			if (!matches(current)) return {outcome: 'kept' as const, worn: current};
			await this.deps.tags.clear(userId, current.guild_id);
			forgetWornGuild(userId);
			return {outcome: 'cleared' as const, worn: current};
		});
		if (found.outcome === 'cleared') {
			const user = await this.deps.users.findUnique(userId);
			if (user) await this.propagateChoice(user);
		}
		return found;
	}

	/**
	 * An admin clears a community's tag (the panel's guild page, clear field `tag`): as a removal. Recorded in the
	 * admin audit log by the caller (`clear_fields`), not in the community's own log.
	 */
	async clearGuildTagAsAdmin(guildId: GuildID): Promise<boolean> {
		const guild = await this.deps.guilds.findUnique(guildId);
		if (!guild?.tag) return false;
		await this.removeTag(guild);
		return true;
	}

	/** A custom emoji was deleted: a tag using it as its badge loses the badge. Never throws. */
	async onEmojiDeleted(guildId: GuildID, emojiId: EmojiID): Promise<void> {
		await this.dropReference(
			guildId,
			(tag) => tag.badgeEmojiId === emojiId,
			(tag) => ({
				...tag,
				badgeEmojiId: null,
				badgeEmojiName: null,
				badgeAnimated: false,
			}),
		);
	}

	/** An invite was deleted: a tag offering it loses its `invite_code`. Never throws. */
	async onInviteDeleted(guildId: GuildID, code: string): Promise<void> {
		await this.dropReference(
			guildId,
			(tag) => tag.inviteCode === code,
			(tag) => ({...tag, inviteCode: null}),
		);
	}

	/** Runs one clearing job. Idempotent: a redelivery walks what is left. */
	async runJob(job: GuildTagJob): Promise<GuildTagJobResult> {
		const guildId = createGuildID(job.guildId);
		if (job.kind === 'wearer_left') {
			const userId = createUserID(job.userId);
			// Back in the community before the job ran: they may keep wearing its tag.
			if (await this.deps.guilds.getMember(guildId, userId)) return {pages: 0, cleared: 0};
			const cleared = await this.clearWorn(userId, (worn) => worn.guild_id === guildId);
			return {pages: 1, cleared: cleared ? 1 : 0};
		}
		const result = await this.walk(guildId, job.kind);
		await this.deps.ledger.done(
			job.kind === 'tag_gone' ? tagGoneEntry(guildId) : reconcileEntry(guildId),
			job.ledgerAt,
		);
		return result;
	}

	/**
	 * Walks the community's wearer index once, a page at a time, and clears each wearer whose choice should go:
	 * - every walk: the community has no tag now (removed, or the community is deleted: no row is no tag), or the
	 *   wearer's choice names an older generation of it (removed, then set again);
	 * - `reconcile` also: the wearer is no longer a member (one member read per wearer).
	 * Each wearer is cleared as their own clear (USER_UPDATE and a member update in each of their communities, so the
	 * gateway's copies drop it too). An index row whose user wears another community (or none) is deleted.
	 */
	private async walk(guildId: GuildID, kind: 'tag_gone' | 'reconcile'): Promise<GuildTagJobResult> {
		const result: GuildTagJobResult = {pages: 0, cleared: 0};
		let after: UserID | undefined;
		for (;;) {
			const rows = await this.deps.tags.listWearers(guildId, after);
			if (rows.length === 0) break;
			result.pages++;
			const current = (await this.deps.guilds.findUnique(guildId))?.tag ?? null;
			for (const row of rows) {
				const member = kind === 'reconcile' ? await this.deps.guilds.getMember(guildId, row.user_id) : true;
				const {outcome, worn} = await this.clearMatching(
					row.user_id,
					(choice) =>
						choice.guild_id === guildId &&
						(current === null || (choice.tag_generation ?? 0n) !== current.generation || !member),
				);
				if (outcome === 'cleared') result.cleared++;
				// No choice, or a choice of another community: this community's index row is stale.
				else if (worn === null || worn.guild_id !== guildId) await this.deps.tags.removeStaleWearer(guildId, row.user_id);
			}
			if (rows.length < GUILD_TAG_BATCH) break;
			after = rows[rows.length - 1]!.user_id;
		}
		return result;
	}

	private async markTagged(guildId: GuildID): Promise<void> {
		try {
			await this.deps.ledger.markTagged(guildId);
		} catch (error) {
			Logger.error({error, guildId: guildId.toString()}, 'Failed to put a community on the tagged set');
		}
	}

	private async dropReference(
		guildId: GuildID,
		references: (tag: GuildTagRecord) => boolean,
		drop: (tag: GuildTagRecord) => GuildTagRecord,
	): Promise<void> {
		try {
			const guild = await this.deps.guilds.findUnique(guildId);
			if (!guild?.tag || !references(guild.tag)) return;
			const updated = await this.writeTag(guild, drop(guild.tag));
			await this.announce(updated);
		} catch (error) {
			Logger.error(
				{error, guildId: guildId.toString()},
				'Failed to drop a deleted emoji or invite from a community tag',
			);
		}
	}

	private async validate(guildId: GuildID, body: GuildTagSetRequest): Promise<GuildTagRecord> {
		const text = validateGuildTagText(body.text);
		if (!text.ok) throw InputValidationError.fromCode('text', ValidationErrorCodes.INVALID_FORMAT);
		let badgeEmojiId: bigint | null = null;
		let badgeEmojiName: string | null = null;
		let badgeAnimated = false;
		const badge = body.badge ?? null;
		if (badge) {
			const hasId = badge.emoji_id !== undefined && badge.emoji_id !== null;
			const hasName = badge.emoji_name !== undefined && badge.emoji_name !== null;
			if (hasId === hasName) throw InputValidationError.fromCode('badge', ValidationErrorCodes.INVALID_FORMAT);
			if (hasId) {
				const emoji = await this.deps.guilds.getEmoji(createEmojiID(badge.emoji_id!), guildId);
				if (!emoji) throw InputValidationError.fromCode('badge.emoji_id', ValidationErrorCodes.CUSTOM_EMOJI_NOT_FOUND);
				badgeEmojiId = emoji.id;
				badgeEmojiName = emoji.name;
				badgeAnimated = emoji.isAnimated;
			} else {
				if (!isValidSingleUnicodeEmoji(badge.emoji_name!)) {
					throw InputValidationError.fromCode('badge.emoji_name', ValidationErrorCodes.NOT_A_VALID_UNICODE_EMOJI);
				}
				badgeEmojiName = badge.emoji_name!;
			}
		}
		let inviteCode: string | null = null;
		if (body.invite_code) {
			const invite = await this.deps.invites.findUnique(createInviteCode(body.invite_code) as InviteCode);
			const permanent = invite !== null && invite.guildId === guildId && invite.maxAge === 0 && invite.maxUses === 0;
			if (!permanent) throw InputValidationError.fromCode('invite_code', ValidationErrorCodes.INVALID_FORMAT);
			inviteCode = invite.code;
		}
		return {text: text.text, badgeEmojiId, badgeEmojiName, badgeAnimated, inviteCode, generation: 0n};
	}

	private async writeTag(guild: Guild, next: GuildTagRecord | null): Promise<Guild> {
		const updated = await this.deps.guilds.upsertPartial(guild.id, guildTagToRow(next), guild.toRow());
		forgetGuildTag(guild.id);
		return updated;
	}

	/** `GUILD_UPDATE` (the guild object with its new `tag`) and one `GUILD_TAG_UPDATE`, both to the community. */
	private async announce(guild: Guild): Promise<void> {
		await this.deps.gateway.dispatchGuild({
			guildId: guild.id,
			event: 'GUILD_UPDATE',
			data: mapGuildToGuildResponse(guild),
		});
		await this.deps.gateway.dispatchGuild({
			guildId: guild.id,
			event: 'GUILD_TAG_UPDATE',
			data: tagUpdatePayload(guild.id, guild.tag),
		});
	}

	private async audit(
		guildId: GuildID,
		userId: UserID,
		previous: GuildTagRecord | null,
		next: GuildTagRecord | null,
		reason: string | null | undefined,
	): Promise<void> {
		const changes = this.deps.auditLog.computeChanges(auditFields(previous), auditFields(next));
		if (!changes || changes.length === 0) return;
		await this.deps.auditLog.record({
			guildId,
			userId,
			action: AuditLogActionType.GUILD_UPDATE,
			targetId: guildId,
			auditLogReason: reason ?? null,
			changes,
		});
	}

	/** A user's own choice changed: `USER_UPDATE` and a member update in each of their communities, as an avatar. */
	private async propagateChoice(user: User): Promise<void> {
		await dispatchUserUpdate(this.deps.gateway, user);
		await propagatePartialUserChange(
			{
				userCacheService: this.deps.userCacheService,
				gatewayService: this.deps.gateway,
				userRepository: this.deps.users,
				guildRepository: this.deps.guilds,
			},
			user,
		);
	}

	private async readWornFresh(userId: UserID): Promise<UserGuildTagResponse | null> {
		const worn = await this.deps.tags.getWorn(userId);
		if (!worn) return null;
		const tags = await this.deps.tags.getManyGuildTags([worn.guild_id]);
		const tag = tags.get(worn.guild_id);
		return tag ? mapUserGuildTag(worn.guild_id, tag) : null;
	}

	private async requireManageGuild(userId: UserID, guildId: GuildID): Promise<void> {
		await this.deps.gateway.getGuildData({userId, guildId});
		await requirePermission(this.deps.gateway, {guildId, userId, permission: Permissions.MANAGE_GUILD});
	}

	/** One of the community's `GUILD_TAG_EDITS`, shared by everyone who manages it. */
	private async takeEdit(guildId: GuildID): Promise<void> {
		const result = await this.deps.rateLimit.checkLimit({
			identifier: `guild_tag_edits:${guildId}`,
			maxAttempts: GUILD_TAG_EDITS.limit,
			windowMs: GUILD_TAG_EDITS.windowMs,
		});
		if (result.allowed) return;
		throw new RateLimitError({
			retryAfter: result.retryAfter,
			retryAfterDecimal: result.retryAfterDecimal,
			limit: result.limit,
			resetTime: result.resetTime,
			resetAfterDecimal: result.resetAfterDecimal,
			scope: 'shared',
		});
	}
}

/**
 * Queues a clearing job. No job key: every job is idempotent, and a key could drop a second leave after a rejoin.
 */
export async function enqueueGuildTagJob(job: GuildTagJob): Promise<void> {
	const {getWorkerService} = await import('@app/api/middleware/ServiceRegistry');
	const payload: Record<string, string> = {};
	for (const [key, value] of Object.entries(job)) if (value !== undefined) payload[key] = String(value);
	await getWorkerService().addJob(CLEAR_GUILD_TAG_WEARERS_TASK, payload);
}

/**
 * Called when a membership is deleted (leave, kick, ban, account deletion): if the user wears this community's tag, a
 * `wearer_left` job takes it off. One key read. Never throws, and never logs the user with the community.
 */
export async function enqueueGuildTagClearForRemovedMember(
	tags: Pick<GuildTagRepository, 'getWorn'>,
	guildId: GuildID,
	userId: UserID,
): Promise<void> {
	try {
		const worn = await tags.getWorn(userId);
		if (worn?.guild_id !== guildId) return;
		await enqueueGuildTagJob({kind: 'wearer_left', guildId, userId});
	} catch (error) {
		Logger.error({error}, 'Failed to queue taking a community tag off a member who left');
	}
}
