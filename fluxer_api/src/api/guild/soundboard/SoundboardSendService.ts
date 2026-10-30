// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createSoundboardSoundID, createUserID, type GuildID, type UserID} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import {
	mapDefaultSoundboardSoundToResponse,
	mapGuildSoundboardSoundToResponse,
} from '@app/api/guild/soundboard/SoundboardMappers';
import type {SoundboardService} from '@app/api/guild/soundboard/SoundboardService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import {Logger} from '@app/api/Logger';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {findSoundboardDefaultSound} from '@fluxer/constants/src/SoundboardConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {UnknownChannelError} from '@fluxer/errors/src/domains/channel/UnknownChannelError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {UnknownGuildSoundboardSoundError} from '@fluxer/errors/src/domains/guild/UnknownGuildSoundboardSoundError';
import {UserNotInVoiceError} from '@fluxer/errors/src/domains/user/UserNotInVoiceError';
import type {SoundboardSoundResponse} from '@fluxer/schema/src/domains/guild/GuildSoundboardSchemas';

const REQUIRED_SEND_PERMISSIONS = Permissions.CONNECT | Permissions.SPEAK | Permissions.USE_SOUNDBOARD;

interface SendSoundboardSoundParams {
	userId: UserID;
	channelId: ChannelID;
	soundId: bigint;
	sourceGuildId: GuildID | null;
}

interface SoundboardEffectSound {
	sound_id: string;
	source_guild_id: string | null;
	sound_volume: number;
	emoji_id: string | null;
	emoji_name: string | null;
	url: string | null;
	duration_ms: number;
	content_type: string | null;
}

function toEffectSound(sound: SoundboardSoundResponse): SoundboardEffectSound {
	return {
		sound_id: sound.sound_id,
		source_guild_id: sound.guild_id,
		sound_volume: sound.volume,
		emoji_id: sound.emoji_id,
		emoji_name: sound.emoji_name,
		url: sound.url,
		duration_ms: sound.duration_ms,
		content_type: sound.content_type,
	};
}

export class SoundboardSendService {
	constructor(
		private readonly soundboardService: SoundboardService,
		private readonly gatewayService: IGatewayService,
		private readonly channelRepository: ChannelRepository,
	) {}

	async send(params: SendSoundboardSoundParams): Promise<void> {
		const {userId, channelId} = params;
		const channel = await this.channelRepository.channelData.findUnique(channelId);
		if (!channel || channel.guildId == null) {
			throw new UnknownChannelError();
		}
		if (channel.type !== ChannelTypes.GUILD_VOICE) {
			throw InputValidationError.fromCode('channel_id', ValidationErrorCodes.CHANNEL_MUST_BE_VOICE);
		}
		const guildId = channel.guildId;
		const permissions = await this.gatewayService.getUserPermissions({guildId, userId, channelId});
		if ((permissions & REQUIRED_SEND_PERMISSIONS) !== REQUIRED_SEND_PERMISSIONS) {
			throw new MissingPermissionsError();
		}
		const {voiceStates} = await this.gatewayService.getVoiceStatesForChannel({guildId, channelId});
		const senderIdString = userId.toString();
		if (!voiceStates.some((state) => state.userId === senderIdString)) {
			throw new UserNotInVoiceError();
		}
		const sound = await this.resolveSound({...params, guildId, permissions});
		const eventData = {
			channel_id: channelId.toString(),
			guild_id: guildId.toString(),
			user_id: senderIdString,
			...sound,
		};
		const deliveredTo = new Set<string>();
		for (const state of voiceStates) {
			if (deliveredTo.has(state.userId)) continue;
			deliveredTo.add(state.userId);
			try {
				await this.gatewayService.dispatchPresence({
					userId: createUserID(BigInt(state.userId)),
					event: 'VOICE_CHANNEL_EFFECT_SEND',
					data: eventData,
				});
			} catch (error) {
				Logger.warn(
					{error, recipient: state.userId, channelId: channelId.toString()},
					'Failed to dispatch VOICE_CHANNEL_EFFECT_SEND',
				);
			}
		}
	}

	private async resolveSound(params: {
		userId: UserID;
		guildId: GuildID;
		soundId: bigint;
		sourceGuildId: GuildID | null;
		permissions: bigint;
	}): Promise<SoundboardEffectSound> {
		const {userId, guildId, soundId, permissions} = params;
		if (params.sourceGuildId == null) {
			const defaultSound = findSoundboardDefaultSound(soundId.toString());
			if (defaultSound) {
				return toEffectSound(mapDefaultSoundboardSoundToResponse(defaultSound));
			}
		}
		const sourceGuildId = params.sourceGuildId ?? guildId;
		if (sourceGuildId !== guildId) {
			if ((permissions & Permissions.USE_EXTERNAL_SOUNDS) !== Permissions.USE_EXTERNAL_SOUNDS) {
				throw new MissingPermissionsError();
			}
			if (!(await this.gatewayService.hasGuildMember({guildId: sourceGuildId, userId}))) {
				throw new UnknownGuildSoundboardSoundError();
			}
		}
		const sound = await this.soundboardService.findSound(sourceGuildId, createSoundboardSoundID(soundId));
		if (!sound?.available) {
			throw new UnknownGuildSoundboardSoundError();
		}
		return toEffectSound(mapGuildSoundboardSoundToResponse(sound));
	}
}
