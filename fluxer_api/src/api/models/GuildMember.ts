// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID, InviteCode, RoleID, UserID} from '@app/api/BrandedTypes';
import type {GuildMemberRow} from '@app/api/database/types/GuildTypes';
import type {JoinSourceType} from '@fluxer/constants/src/GuildConstants';
import type {MentionReplyPreference} from '@fluxer/constants/src/UserConstants';

export class GuildMember {
	readonly guildId: GuildID;
	readonly userId: UserID;
	readonly joinedAt: Date;
	readonly nickname: string | null;
	readonly avatarHash: string | null;
	readonly bannerHash: string | null;
	readonly bio: string | null;
	readonly pronouns: string | null;
	readonly accentColor: number | null;
	readonly joinSourceType: JoinSourceType | null;
	readonly sourceInviteCode: InviteCode | null;
	readonly inviterId: UserID | null;
	readonly isDeaf: boolean;
	readonly isMute: boolean;
	readonly communicationDisabledUntil: Date | null;
	readonly roleIds: Set<RoleID>;
	readonly isPremiumSanitized: boolean;
	readonly isTemporary: boolean;
	readonly profileFlags: number;
	readonly mentionFlags: MentionReplyPreference;
	/** The worn banner, denormalised from `guild_nameplates` (member cosmetics). */
	readonly nameplateId: bigint | null;
	readonly nameplateHash: string | null;
	/** Where the worn banner comes from (0 = instance). Never sent to anyone but the wearer. */
	readonly nameplateSourceGuildId: bigint | null;
	readonly nameFontId: bigint | null;
	readonly nameFontHash: string | null;
	/** The worn personal banner (personal banners); viewers get it only where the community displays it. */
	readonly personalNameplateId: bigint | null;
	/** The worn flag banner's code (flag banners); viewers get it only where the community shows flags. */
	readonly flagBanner: string | null;
	/** The worn preset banner's code (preset name banners); never worn together with a flag banner. */
	readonly presetBanner: string | null;
	readonly version: number;

	constructor(row: GuildMemberRow) {
		this.guildId = row.guild_id;
		this.userId = row.user_id;
		this.joinedAt = row.joined_at;
		this.nickname = row.nick ?? null;
		this.avatarHash = row.avatar_hash ?? null;
		this.bannerHash = row.banner_hash ?? null;
		this.bio = row.bio ?? null;
		this.pronouns = row.pronouns ?? null;
		this.accentColor = row.accent_color ?? null;
		this.joinSourceType = (row.join_source_type ?? null) as JoinSourceType | null;
		this.sourceInviteCode = row.source_invite_code ?? null;
		this.inviterId = row.inviter_id ?? null;
		this.isDeaf = row.deaf ?? false;
		this.isMute = row.mute ?? false;
		this.communicationDisabledUntil = row.communication_disabled_until ?? null;
		this.roleIds = row.role_ids ?? new Set();
		this.isPremiumSanitized = row.is_premium_sanitized ?? false;
		this.isTemporary = row.temporary ?? false;
		this.profileFlags = row.profile_flags ?? 0;
		this.mentionFlags = row.mention_flags ?? 0;
		this.nameplateId = row.nameplate_id ?? null;
		this.nameplateHash = row.nameplate_hash ?? null;
		this.nameplateSourceGuildId = row.nameplate_source_guild_id ?? null;
		this.nameFontId = row.name_font_id ?? null;
		this.nameFontHash = row.name_font_hash ?? null;
		this.personalNameplateId = row.personal_nameplate_id ?? null;
		this.flagBanner = row.flag_banner ?? null;
		this.presetBanner = row.preset_banner ?? null;
		this.version = row.version;
	}

	toRow(): GuildMemberRow {
		return {
			guild_id: this.guildId,
			user_id: this.userId,
			joined_at: this.joinedAt,
			nick: this.nickname,
			avatar_hash: this.avatarHash,
			banner_hash: this.bannerHash,
			bio: this.bio,
			pronouns: this.pronouns,
			accent_color: this.accentColor,
			join_source_type: this.joinSourceType,
			source_invite_code: this.sourceInviteCode,
			inviter_id: this.inviterId,
			deaf: this.isDeaf,
			mute: this.isMute,
			communication_disabled_until: this.communicationDisabledUntil,
			role_ids: this.roleIds.size > 0 ? this.roleIds : null,
			is_premium_sanitized: this.isPremiumSanitized,
			temporary: this.isTemporary,
			profile_flags: this.profileFlags || null,
			mention_flags: this.mentionFlags || null,
			nameplate_id: this.nameplateId,
			nameplate_hash: this.nameplateHash,
			nameplate_source_guild_id: this.nameplateSourceGuildId,
			name_font_id: this.nameFontId,
			name_font_hash: this.nameFontHash,
			personal_nameplate_id: this.personalNameplateId,
			flag_banner: this.flagBanner,
			preset_banner: this.presetBanner,
			version: this.version,
		};
	}
}
