// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ApiContext} from '@app/api/ApiContext';
import {mapUserToAdminResponse} from '@app/api/admin/models/UserTypes';
import type {AdminAuditService} from '@app/api/admin/services/AdminAuditService';
import {confirmEmailOwnership} from '@app/api/auth/EmailOwnership';
import {createUserID, type UserID} from '@app/api/BrandedTypes';
import {LocalDate} from '@app/api/database/LocalDate';
import type {EnforcementDecisionRow} from '@app/api/database/types/EnforcementTypes';
import type {EnforcementActor} from '@app/api/enforcement/EnforcementActor';
import {decisionAuditMetadata, type EnforcementDecisionService} from '@app/api/enforcement/EnforcementDecisionService';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {DiscriminatorService} from '@app/api/infrastructure/DiscriminatorService';
import type {EntityAssetService, PreparedAssetUpload} from '@app/api/infrastructure/EntityAssetService';
import {getEmailDeliveryState} from '@app/api/instance/AccountsConfigCache';
import {requireGrantedTargetACLs} from '@app/api/middleware/AdminMiddleware';
import {
	getCosmeticsService,
	getGuildTagService,
	getInstanceConfigRepository,
	getKVAccountDeletionQueue,
	getPersonalNameplateRepository,
	getPersonalNameplateService,
	getUserRepository,
} from '@app/api/middleware/ServiceSingletons';
import type {User} from '@app/api/models/User';
import type {UserCustomStatus} from '@app/api/models/UserCustomStatus';
import {enqueueStripeCustomerEmailSync} from '@app/api/stripe/StripeCustomer';
import {
	type PartialUserChangePropagationDeps,
	propagateUserUpdate,
} from '@app/api/user/services/PartialUserChangePropagation';
import {clearPendingDeletion, resetTiedBulkMessageDeletion} from '@app/api/user/services/PendingDeletionCoordinator';
import type {UserAccountSettingsService} from '@app/api/user/services/UserAccountSettingsService';
import {assertNoDiscriminatorChange} from '@app/api/user/UniqueUsernames';
import {renameUser} from '@app/api/user/UserRename';
import {BELOW_MINIMUM_AGE_TRAIT, DOB_DEFERRED_TRAIT} from '@app/api/user/UserTraits';
import {EmailDeliveryStates} from '@fluxer/constants/src/AccountConfigConstants';
import {DeletionReasons} from '@fluxer/constants/src/Core';
import {isPlausibleDateOfBirth} from '@fluxer/constants/src/RegionalMinimumAge';
import {UserFlags} from '@fluxer/constants/src/UserConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {AccessDeniedError} from '@fluxer/errors/src/domains/core/AccessDeniedError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {UnknownNameplateError} from '@fluxer/errors/src/domains/cosmetics/UnknownNameplateError';
import {UnknownUserError} from '@fluxer/errors/src/domains/user/UnknownUserError';
import type {
	AdminUserClearFieldsRequest,
	AdminUserCustomStatusClearRequest,
	AdminUserCustomStatusClearResponse,
	AdminUserCustomStatusResponse,
	ChangeDobRequest,
	ChangeEmailRequest,
	ChangeUsernameRequest,
	SetUserBotStatusRequest,
	SetUserSystemStatusRequest,
	UserProfileField,
	VerifyUserEmailRequest,
} from '@fluxer/schema/src/domains/admin/AdminUserSchemas';

interface AdminUserProfileServiceDeps {
	apiContext: ApiContext;
	discriminatorService: DiscriminatorService;
	entityAssetService: EntityAssetService;
	auditService: AdminAuditService;
	userUpdateDeps: PartialUserChangePropagationDeps;
	guildRepository: GuildRepository;
	enforcement: EnforcementDecisionService;
}

/** The field `personal_nameplate` is not a user column: it is every slot of the user's own banners. */
const PERSONAL_NAMEPLATE_FIELD = 'personal_nameplate' satisfies UserProfileField;
/** The field `flag_banner` is not a user column either: it is the flag banner on each of the user's memberships. */
const FLAG_BANNER_FIELD = 'flag_banner' satisfies UserProfileField;
/** The field `guild_tag` is not a user column either: it is the community tag the user wears (community tags). */
const GUILD_TAG_FIELD = 'guild_tag' satisfies UserProfileField;

/** The community tag the user wears, as evidence: its community id and text (one key read, two for the text). */
async function wornGuildTagEvidence(userId: UserID): Promise<string | null> {
	const {tag} = await getGuildTagService().getWorn(userId);
	return tag ? `${tag.guild_id}:${tag.text}` : null;
}

/** The distinct flag banner codes the user wears, sorted (one member read per community they are in). */
async function wornFlagBanners(userId: UserID, guildRepository: GuildRepository): Promise<Array<string>> {
	const guildIds = await getUserRepository().getUserGuildIds(userId);
	const members = await Promise.all(guildIds.map((guildId) => guildRepository.getMember(guildId, userId)));
	return [...new Set(members.flatMap((member) => (member?.flagBanner ? [member.flagBanner] : [])))].sort();
}

/** The user's slots that still hold a picture (active, or being deleted), in slot order; one bounded read. */
async function personalSlotsWithPicture(userId: UserID) {
	const rows = await getPersonalNameplateRepository().listSlots(userId);
	return rows.filter((row) => row.state !== 'empty' && row.hash != null);
}

/**
 * The values the fields hold now, saved as evidence under an enforcement basis. A field with no value is left out.
 * `personal_nameplate` is the hashes of the user's active banners, in slot order, joined with commas; `flag_banner`
 * the distinct flag banner codes the user wears, sorted and joined with commas; `guild_tag` the worn community's id and
 * its tag text, as `<guild id>:<text>`.
 */
async function profileValues(
	user: User,
	fields: ReadonlyArray<UserProfileField>,
	guildRepository: GuildRepository,
): Promise<Map<UserProfileField, string>> {
	const flags = fields.includes(FLAG_BANNER_FIELD) ? (await wornFlagBanners(user.id, guildRepository)).join(',') : null;
	const guildTag = fields.includes(GUILD_TAG_FIELD) ? await wornGuildTagEvidence(user.id) : null;
	const personal = fields.includes(PERSONAL_NAMEPLATE_FIELD)
		? (await personalSlotsWithPicture(user.id))
				.filter((row) => row.state === 'active')
				.map((row) => row.hash)
				.join(',')
		: null;
	const current: Record<UserProfileField, string | null> = {
		avatar: user.avatarHash,
		banner: user.bannerHash,
		bio: user.bio,
		pronouns: user.pronouns,
		global_name: user.globalName,
		personal_nameplate: personal || null,
		flag_banner: flags || null,
		guild_tag: guildTag,
	};
	return new Map(fields.flatMap((field) => (current[field] ? [[field, current[field]] as const] : [])));
}

function customStatusResponse(status: UserCustomStatus | null): AdminUserCustomStatusResponse {
	if (!status) return {custom_status: null, expired: false};
	return {
		custom_status: {
			text: status.text,
			expires_at: status.expiresAt?.toISOString() ?? null,
			emoji_id: status.emojiId?.toString() ?? null,
			emoji_name: status.emojiName,
			emoji_animated: status.emojiAnimated,
		},
		expired: status.isExpired(),
	};
}

function customStatusValue(status: UserCustomStatus): string {
	const emoji = status.emojiId
		? `<${status.emojiAnimated ? 'a' : ''}:${status.emojiName ?? ''}:${status.emojiId}>`
		: status.emojiName;
	return [emoji, status.text].filter(Boolean).join(' ');
}

function isPlausibleAdminDateOfBirth(value: string): boolean {
	const [year, month, day] = value.split('-').map(Number);
	const now = new Date();
	return isPlausibleDateOfBirth(
		{year: year!, month: month!, day: day!},
		{year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, day: now.getUTCDate()},
	);
}

export class AdminUserProfileService {
	constructor(private readonly deps: AdminUserProfileServiceDeps) {}

	async clearUserFields(userId: UserID, {fields, basis}: AdminUserClearFieldsRequest, actor: EnforcementActor) {
		const {users: userRepository, cache: cacheService} = this.deps.apiContext.services;
		const user = await userRepository.findUniqueAssert(userId);
		const resetFields = [...new Set(fields)];
		let updatedUser = user;
		const clear = async () => {
			updatedUser = await this.clearFields(user, resetFields);
		};
		let decision: EnforcementDecisionRow | null = null;
		if (basis.type === 'enforcement') {
			({decision} = await this.deps.enforcement.record(
				{
					subject: {type: 'user', user},
					kind: 'profile_reset',
					input: basis.decision,
					profileReset: {
						fields: resetFields,
						values: await profileValues(user, resetFields, this.deps.guildRepository),
					},
					actor,
				},
				clear,
			));
		} else {
			await clear();
		}
		await this.deps.auditService.createAuditLog({
			adminUserId: actor.adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'clear_fields',
			auditLogReason: actor.internalNote,
			metadata: new Map([
				['fields', resetFields.join(',')],
				['basis', basis.type],
				...(decision ? decisionAuditMetadata(decision) : []),
			]),
		});
		return {
			user: await mapUserToAdminResponse(updatedUser, cacheService, actor.acls),
		};
	}

	async getCustomStatus(userId: UserID): Promise<AdminUserCustomStatusResponse> {
		const settings = await this.deps.apiContext.services.users.findSettings(userId);
		if (!settings) throw new UnknownUserError();
		return customStatusResponse(settings.customStatus);
	}

	async clearCustomStatus(
		userId: UserID,
		{basis}: AdminUserCustomStatusClearRequest,
		actor: EnforcementActor,
		settingsService: UserAccountSettingsService,
	): Promise<AdminUserCustomStatusClearResponse> {
		const user = await this.deps.apiContext.services.users.findUniqueAssert(userId);
		const current = (await settingsService.findSettings(userId)).customStatus;
		if (!current || current.isExpired()) return {...customStatusResponse(current), cleared: false};
		const value = customStatusValue(current);
		const clear = async () => {
			await settingsService.updateSettings({userId, data: {custom_status: null}, ageUser: user, flags: user.flags});
		};
		let decision: EnforcementDecisionRow | null = null;
		if (basis.type === 'enforcement') {
			({decision} = await this.deps.enforcement.record(
				{
					subject: {type: 'user', user},
					kind: 'profile_reset',
					input: basis.decision,
					profileReset: {fields: ['custom_status'], values: new Map([['custom_status', value]])},
					actor,
				},
				clear,
			));
		} else {
			await clear();
		}
		await this.deps.auditService.createAuditLog({
			adminUserId: actor.adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'clear_custom_status',
			auditLogReason: actor.internalNote,
			metadata: new Map([
				['custom_status', value],
				['basis', basis.type],
				...(decision ? decisionAuditMetadata(decision) : []),
			]),
		});
		return {...customStatusResponse(current), cleared: true};
	}

	private async clearFields(user: User, fields: ReadonlyArray<UserProfileField>): Promise<User> {
		const {entityAssetService, userUpdateDeps} = this.deps;
		const updates: Record<string, null | string> = {};
		const preparedAssets: Array<PreparedAssetUpload> = [];
		for (const field of fields) {
			if (field === PERSONAL_NAMEPLATE_FIELD || field === FLAG_BANNER_FIELD || field === GUILD_TAG_FIELD) continue;
			if (field === 'avatar' || field === 'banner') {
				const prepared = await entityAssetService.prepareAssetUpload({
					assetType: field,
					entityType: 'user',
					entityId: user.id,
					previousHash: field === 'avatar' ? user.avatarHash : user.bannerHash,
					base64Image: null,
					errorPath: field,
				});
				preparedAssets.push(prepared);
				updates[`${field}_hash`] = prepared.newHash;
			} else {
				updates[field] = null;
			}
		}
		let updatedUser = user;
		if (Object.keys(updates).length > 0) {
			updatedUser = await this.deps.apiContext.services.users.patchUpsert(user.id, updates, user.toRow());
			await entityAssetService.commitAssetChanges(preparedAssets);
			await propagateUserUpdate(userUpdateDeps, user, updatedUser);
		}
		if (fields.includes(PERSONAL_NAMEPLATE_FIELD)) {
			await this.clearPersonalNameplates(user.id);
		}
		if (fields.includes(FLAG_BANNER_FIELD)) {
			// Every membership, each through the member write: its GUILD_MEMBER_UPDATE goes out at once.
			await getCosmeticsService().clearFlagEverywhere(user.id);
		}
		if (fields.includes(GUILD_TAG_FIELD)) {
			// Through the user's own clear: USER_UPDATE and a member update in each of their communities.
			await getGuildTagService().clearWorn(user.id, () => true);
		}
		return updatedUser;
	}

	/**
	 * Deletes every personal banner of the user through the user's own delete (personal banners spec 5.6): each slot
	 * becomes `deleting` and leaves every new payload at once, and its `personal_deleted` job clears the wearers,
	 * retires the picture and empties the slot, keeping its id. No picture is deleted here (lesson a). A slot already
	 * being deleted has its job queued again; one emptied meanwhile is skipped.
	 */
	private async clearPersonalNameplates(userId: UserID): Promise<void> {
		const service = getPersonalNameplateService();
		for (const row of await personalSlotsWithPicture(userId)) {
			try {
				await service.delete(userId, row.slot);
			} catch (error) {
				if (!(error instanceof UnknownNameplateError)) throw error;
			}
		}
	}

	async setUserBotStatus(
		data: SetUserBotStatusRequest,
		adminUserId: UserID,
		auditLogReason: string | null,
		acls: ReadonlySet<string>,
	) {
		const {users: userRepository, cache: cacheService} = this.deps.apiContext.services;
		const {auditService, userUpdateDeps} = this.deps;
		const userId = createUserID(data.user_id);
		const user = await userRepository.findUniqueAssert(userId);
		if (data.bot && user.acls.size > 0) {
			throw new AccessDeniedError();
		}
		const updates: Record<string, boolean> = {bot: data.bot};
		if (!data.bot) {
			updates['system'] = false;
		}
		const updatedUser = await userRepository.patchUpsert(userId, updates, user.toRow());
		await propagateUserUpdate(userUpdateDeps, user, updatedUser);
		await auditService.createAuditLog({
			adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'set_bot_status',
			auditLogReason,
			metadata: new Map([['bot', data.bot.toString()]]),
		});
		return {
			user: await mapUserToAdminResponse(updatedUser, cacheService, acls),
		};
	}

	async setUserSystemStatus(
		data: SetUserSystemStatusRequest,
		adminUserId: UserID,
		auditLogReason: string | null,
		acls: ReadonlySet<string>,
	) {
		const {users: userRepository, cache: cacheService} = this.deps.apiContext.services;
		const {auditService, userUpdateDeps} = this.deps;
		const userId = createUserID(data.user_id);
		const user = await userRepository.findUniqueAssert(userId);
		if (data.system && !user.isBot) {
			throw InputValidationError.fromCode(
				'system',
				ValidationErrorCodes.USER_MUST_BE_A_BOT_TO_BE_MARKED_AS_A_SYSTEM_USER,
			);
		}
		const updatedUser = await userRepository.patchUpsert(userId, {system: data.system}, user.toRow());
		await propagateUserUpdate(userUpdateDeps, user, updatedUser);
		await auditService.createAuditLog({
			adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'set_system_status',
			auditLogReason,
			metadata: new Map([['system', data.system.toString()]]),
		});
		return {
			user: await mapUserToAdminResponse(updatedUser, cacheService, acls),
		};
	}

	async verifyUserEmail(
		data: VerifyUserEmailRequest,
		adminUserId: UserID,
		auditLogReason: string | null,
		acls: ReadonlySet<string>,
	) {
		const {users: userRepository, cache: cacheService} = this.deps.apiContext.services;
		const {auditService, userUpdateDeps} = this.deps;
		const userId = createUserID(data.user_id);
		const user = await userRepository.findUniqueAssert(userId);
		requireGrantedTargetACLs(acls, user.acls);
		const updatedUser = await confirmEmailOwnership(this.deps.apiContext, user);
		await propagateUserUpdate(userUpdateDeps, user, updatedUser);
		await enqueueStripeCustomerEmailSync(this.deps.apiContext.services.worker, user, updatedUser);
		await auditService.createAuditLog({
			adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'verify_email',
			auditLogReason,
			metadata: new Map([['email', user.email ?? 'null']]),
		});
		return {
			user: await mapUserToAdminResponse(updatedUser, cacheService, acls),
		};
	}

	async changeUsername(
		data: ChangeUsernameRequest,
		adminUserId: UserID,
		auditLogReason: string | null,
		acls: ReadonlySet<string>,
	) {
		const {users: userRepository, cache: cacheService} = this.deps.apiContext.services;
		const userId = createUserID(data.user_id);
		const user = await userRepository.findUniqueAssert(userId);
		if (!user.isBot && (await getInstanceConfigRepository().usesUniqueUsernames())) {
			assertNoDiscriminatorChange(data.discriminator, user.discriminator);
		}
		const updatedUser = await renameUser(
			this.deps,
			user,
			{username: data.username, discriminator: data.discriminator},
			{reason: 'admin_action', actorUserId: adminUserId},
		);
		await this.deps.auditService.createAuditLog({
			adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'change_username',
			auditLogReason,
			metadata: new Map([
				['old_username', user.username],
				['new_username', data.username],
				['discriminator', updatedUser.discriminator.toString()],
			]),
		});
		return {
			user: await mapUserToAdminResponse(updatedUser, cacheService, acls),
		};
	}

	async changeEmail(
		data: ChangeEmailRequest,
		adminUserId: UserID,
		auditLogReason: string | null,
		acls: ReadonlySet<string>,
	) {
		const {
			users: userRepository,
			cache: cacheService,
			contactChangeLog: contactChangeLogService,
			worker: workerService,
		} = this.deps.apiContext.services;
		const {auditService, userUpdateDeps} = this.deps;
		const userId = createUserID(data.user_id);
		const user = await userRepository.findUniqueAssert(userId);
		requireGrantedTargetACLs(acls, user.acls);
		const updatedUser = await userRepository.patchUpsert(
			userId,
			{
				email: data.email,
				email_verified: getEmailDeliveryState() !== EmailDeliveryStates.ON,
			},
			user.toRow(),
		);
		await propagateUserUpdate(userUpdateDeps, user, updatedUser);
		await contactChangeLogService.recordDiff({
			oldUser: user,
			newUser: updatedUser,
			reason: 'admin_action',
			actorUserId: adminUserId,
		});
		await enqueueStripeCustomerEmailSync(workerService, user, updatedUser);
		await auditService.createAuditLog({
			adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'change_email',
			auditLogReason,
			metadata: new Map([
				['old_email', user.email ?? 'null'],
				['new_email', data.email],
			]),
		});
		return {
			user: await mapUserToAdminResponse(updatedUser, cacheService, acls),
		};
	}

	async changeDob(
		data: ChangeDobRequest,
		adminUserId: UserID,
		auditLogReason: string | null,
		acls: ReadonlySet<string>,
	) {
		const {users: userRepository, cache: cacheService} = this.deps.apiContext.services;
		const {auditService, userUpdateDeps} = this.deps;
		const userId = createUserID(data.user_id);
		const user = await userRepository.findUniqueAssert(userId);
		const traits = user.traits;
		traits.delete(DOB_DEFERRED_TRAIT);
		const clearedBelowMinimumAge = traits.delete(BELOW_MINIMUM_AGE_TRAIT);
		let updatedUser = await userRepository.patchUpsert(
			userId,
			{
				date_of_birth: LocalDate.fromString(data.date_of_birth),
				traits: traits.size > 0 ? traits : null,
			},
			user.toRow(),
		);
		if (clearedBelowMinimumAge && updatedUser.deletionReasonCode === DeletionReasons.BELOW_MINIMUM_AGE) {
			updatedUser = await userRepository.updateDeletionSchedule(updatedUser, {
				flags: updatedUser.flags & ~UserFlags.DELETED,
				pending_deletion_at: null,
				deletion_reason_code: null,
				deletion_public_reason: null,
				deletion_audit_log_reason: null,
				...resetTiedBulkMessageDeletion(updatedUser),
			});
			await clearPendingDeletion({userId, deletionQueue: getKVAccountDeletionQueue()});
		}
		await propagateUserUpdate(userUpdateDeps, user, updatedUser);
		await auditService.createAuditLog({
			adminUserId,
			targetType: 'user',
			targetId: BigInt(userId),
			action: 'change_dob',
			auditLogReason,
			metadata: new Map([
				['old_dob', user.dateOfBirth ?? 'null'],
				['new_dob', data.date_of_birth],
				['cleared_below_minimum_age', clearedBelowMinimumAge ? 'true' : 'false'],
				['outside_plausible_range', isPlausibleAdminDateOfBirth(data.date_of_birth) ? 'false' : 'true'],
			]),
		});
		return {
			user: await mapUserToAdminResponse(updatedUser, cacheService, acls),
		};
	}
}
