// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	createSoundboardSoundID,
	type EmojiID,
	type GuildID,
	type SoundboardSoundID,
	type UserID,
} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import type {ContentHelpers} from '@app/api/guild/services/content/ContentHelpers';
import type {ExpressionAssetPurger} from '@app/api/guild/services/content/ExpressionAssetPurger';
import {resolveGuildLimit} from '@app/api/guild/services/content/ExpressionHelpers';
import {encodeSoundboardAudioAsOpus, soundboardUploadHash} from '@app/api/guild/soundboard/SoundboardAudioEncoding';
import {
	mapDefaultSoundboardSoundToResponse,
	mapGuildSoundboardSoundToResponse,
	soundboardSoundS3Key,
} from '@app/api/guild/soundboard/SoundboardMappers';
import type {SoundboardRepository} from '@app/api/guild/soundboard/SoundboardRepository';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {IMediaService} from '@app/api/infrastructure/IMediaService';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import {Logger} from '@app/api/Logger';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {serializeSoundboardSoundForAudit} from '@app/api/utils/AuditSerializationUtils';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {
	MAX_GUILD_SOUNDBOARD_SOUNDS,
	SOUNDBOARD_DEFAULT_SOUNDS,
	SOUNDBOARD_SOUND_DEFAULT_VOLUME,
	SOUNDBOARD_SOUND_EXT_TO_MIME,
	SOUNDBOARD_SOUND_MAX_BYTES,
	SOUNDBOARD_SOUND_MAX_DURATION_MS,
	SOUNDBOARD_SOUND_MIN_DURATION_MS,
	type SoundboardSoundExtension,
	soundboardSoundExtensionFromFormat,
	soundboardSoundExtensionFromMime,
} from '@fluxer/constants/src/SoundboardConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MaxGuildSoundboardSoundsError} from '@fluxer/errors/src/domains/guild/MaxGuildSoundboardSoundsError';
import {UnknownGuildSoundboardSoundError} from '@fluxer/errors/src/domains/guild/UnknownGuildSoundboardSoundError';
import type {SoundboardSoundResponse} from '@fluxer/schema/src/domains/guild/GuildSoundboardSchemas';

interface ProcessedSoundboardAudio {
	bytes: Buffer;
	extension: SoundboardSoundExtension;
	contentType: string;
	durationMs: number;
	hash: string;
}

export class SoundboardService {
	constructor(
		private readonly repository: SoundboardRepository,
		private readonly gatewayService: IGatewayService,
		private readonly storageService: IStorageService,
		private readonly mediaService: IMediaService,
		private readonly snowflakeService: ISnowflakeService,
		private readonly contentHelpers: ContentHelpers,
		private readonly assetPurger: ExpressionAssetPurger,
		private readonly limitConfigService: LimitConfigService,
	) {}

	listDefaultSounds(): Array<SoundboardSoundResponse> {
		return SOUNDBOARD_DEFAULT_SOUNDS.map(mapDefaultSoundboardSoundToResponse);
	}

	async listSounds(params: {userId: UserID; guildId: GuildID}): Promise<Array<SoundboardSoundResponse>> {
		const {userId, guildId} = params;
		await this.gatewayService.getGuildData({userId, guildId});
		const sounds = await this.repository.listSounds(guildId);
		return sounds.map(mapGuildSoundboardSoundToResponse);
	}

	async getSound(params: {
		userId: UserID;
		guildId: GuildID;
		soundId: SoundboardSoundID;
	}): Promise<SoundboardSoundResponse> {
		const {userId, guildId, soundId} = params;
		await this.gatewayService.getGuildData({userId, guildId});
		const sound = await this.repository.getSound(guildId, soundId);
		if (!sound) throw new UnknownGuildSoundboardSoundError();
		return mapGuildSoundboardSoundToResponse(sound);
	}

	async findSound(guildId: GuildID, soundId: SoundboardSoundID): Promise<GuildSoundboardSound | null> {
		return this.repository.getSound(guildId, soundId);
	}

	async createSound(
		params: {
			userId: UserID;
			guildId: GuildID;
			name: string;
			sound: string;
			volume?: number | null;
			emojiId?: EmojiID | null;
			emojiName?: string | null;
		},
		auditLogReason?: string | null,
	): Promise<SoundboardSoundResponse> {
		const {userId, guildId, name} = params;
		contentModerationService.scanText(name, this.moderationContext(userId, guildId));
		const guildData = await this.gatewayService.getGuildData({userId, guildId});
		await this.contentHelpers.checkPermission({userId, guildId, permission: Permissions.CREATE_EXPRESSIONS});
		const existing = await this.repository.listSounds(guildId);
		const maxSounds = resolveGuildLimit(
			this.limitConfigService,
			'max_guild_soundboard_sounds',
			MAX_GUILD_SOUNDBOARD_SOUNDS,
			guildData.features,
		);
		if (existing.length >= maxSounds) {
			throw new MaxGuildSoundboardSoundsError(maxSounds);
		}
		const audio = await this.processAudio(params.sound);
		const s3Key = soundboardSoundS3Key(guildId, audio.hash, audio.extension);
		try {
			await this.storageService.uploadObject({
				bucket: Config.s3.buckets.cdn,
				key: s3Key,
				body: new Uint8Array(audio.bytes),
				contentType: audio.contentType,
			});
		} catch (error) {
			Logger.error({error, guildId: guildId.toString(), s3Key}, 'Failed to upload soundboard sound to S3');
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.FAILED_TO_UPLOAD_IMAGE);
		}
		const sound = new GuildSoundboardSound({
			guild_id: guildId,
			sound_id: createSoundboardSoundID(await this.snowflakeService.generate()),
			name,
			volume: params.volume ?? SOUNDBOARD_SOUND_DEFAULT_VOLUME,
			emoji_id: params.emojiId ?? null,
			emoji_name: params.emojiName ?? null,
			hash: audio.hash,
			extension: audio.extension,
			content_type: audio.contentType,
			duration_ms: audio.durationMs,
			size_bytes: audio.bytes.length,
			user_id: userId,
			available: true,
			created_at: new Date(),
			version: 1,
		});
		try {
			await this.repository.upsertSound(sound);
		} catch (error) {
			Logger.error({error, guildId: guildId.toString(), s3Key}, 'Failed to persist soundboard sound; rolling back S3');
			const referenced = existing.some((other) => other.hash === audio.hash && other.extension === audio.extension);
			if (!referenced) {
				await this.storageService.deleteObject(Config.s3.buckets.cdn, s3Key).catch(() => {});
			}
			throw error;
		}
		const response = mapGuildSoundboardSoundToResponse(sound);
		await this.gatewayService.dispatchGuild({guildId, event: 'GUILD_SOUNDBOARD_SOUND_CREATE', data: response});
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId,
			action: AuditLogActionType.SOUNDBOARD_SOUND_CREATE,
			targetId: sound.id,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(null, serializeSoundboardSoundForAudit(sound)),
		});
		return response;
	}

	async updateSound(
		params: {
			userId: UserID;
			guildId: GuildID;
			soundId: SoundboardSoundID;
			name?: string;
			volume?: number | null;
			emojiId?: EmojiID | null;
			emojiName?: string | null;
		},
		auditLogReason?: string | null,
	): Promise<SoundboardSoundResponse> {
		const {userId, guildId, soundId} = params;
		if (params.name !== undefined) {
			contentModerationService.scanText(params.name, this.moderationContext(userId, guildId));
		}
		const sound = await this.repository.getSound(guildId, soundId);
		if (!sound) throw new UnknownGuildSoundboardSoundError();
		await this.contentHelpers.checkModifyExpressionPermission({userId, guildId, creatorId: sound.userId});
		const updated = new GuildSoundboardSound({
			...sound.toRow(),
			name: params.name ?? sound.name,
			volume: params.volume ?? sound.volume,
			emoji_id: params.emojiId === undefined ? sound.emojiId : params.emojiId,
			emoji_name: params.emojiName === undefined ? sound.emojiName : params.emojiName,
			version: sound.version + 1,
		});
		await this.repository.upsertSound(updated);
		const response = mapGuildSoundboardSoundToResponse(updated);
		await this.gatewayService.dispatchGuild({guildId, event: 'GUILD_SOUNDBOARD_SOUND_UPDATE', data: response});
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId,
			action: AuditLogActionType.SOUNDBOARD_SOUND_UPDATE,
			targetId: soundId,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(
				serializeSoundboardSoundForAudit(sound),
				serializeSoundboardSoundForAudit(updated),
			),
		});
		return response;
	}

	async deleteSound(
		params: {userId: UserID; guildId: GuildID; soundId: SoundboardSoundID},
		auditLogReason?: string | null,
	): Promise<void> {
		const {userId, guildId, soundId} = params;
		const sounds = await this.repository.listSounds(guildId);
		const sound = sounds.find((entry) => entry.id === soundId);
		if (!sound) throw new UnknownGuildSoundboardSoundError();
		await this.contentHelpers.checkModifyExpressionPermission({userId, guildId, creatorId: sound.userId});
		await this.repository.deleteSound(guildId, soundId);
		const stillReferenced = sounds.some(
			(other) => other.id !== soundId && other.hash === sound.hash && other.extension === sound.extension,
		);
		if (!stillReferenced) {
			await this.purgeAsset(sound);
		}
		await this.gatewayService.dispatchGuild({
			guildId,
			event: 'GUILD_SOUNDBOARD_SOUND_DELETE',
			data: {guild_id: guildId.toString(), sound_id: soundId.toString()},
		});
		await this.contentHelpers.guildAuditLogService.record({
			guildId,
			userId,
			action: AuditLogActionType.SOUNDBOARD_SOUND_DELETE,
			targetId: soundId,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(serializeSoundboardSoundForAudit(sound), null),
		});
	}

	async purgeGuildSounds(guildId: GuildID): Promise<void> {
		const sounds = await this.repository.listSounds(guildId);
		if (sounds.length === 0) return;
		await this.repository.deleteAllSounds(guildId);
		const unique = new Map(sounds.map((sound) => [`${sound.hash}.${sound.extension}`, sound]));
		await Promise.all(Array.from(unique.values(), (sound) => this.purgeAsset(sound)));
	}

	private async purgeAsset(sound: GuildSoundboardSound): Promise<void> {
		await this.assetPurger
			.purgeSoundboardSound({guildId: sound.guildId.toString(), hash: sound.hash, extension: sound.extension})
			.catch((error) => {
				Logger.error(
					{error, guildId: sound.guildId.toString(), soundId: sound.id.toString()},
					'Failed to queue soundboard sound deletion',
				);
			});
	}

	private moderationContext(userId: UserID, guildId: GuildID) {
		return {
			userId,
			guildId,
			channelId: null,
			messageId: null,
			surface: 'soundboard_sound' as const,
		};
	}

	private async processAudio(base64Audio: string): Promise<ProcessedSoundboardAudio> {
		const trimmed = base64Audio.includes(',') ? (base64Audio.split(',')[1] ?? '') : base64Audio;
		let bytes: Buffer;
		try {
			bytes = Buffer.from(trimmed, 'base64');
		} catch {
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.INVALID_BASE64_FORMAT);
		}
		if (bytes.length === 0) {
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.INVALID_BASE64_FORMAT);
		}
		if (bytes.length > SOUNDBOARD_SOUND_MAX_BYTES) {
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.SOUNDBOARD_SOUND_SIZE_EXCEEDS_LIMIT, {
				max_bytes: SOUNDBOARD_SOUND_MAX_BYTES,
			});
		}
		const metadata = await this.mediaService.getMetadata({
			type: 'base64',
			base64: trimmed,
			version: 2,
			nsfw: 'allow',
		});
		if (!metadata) {
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.SOUNDBOARD_SOUND_INVALID_FORMAT);
		}
		const extension =
			soundboardSoundExtensionFromFormat(metadata.format) ?? soundboardSoundExtensionFromMime(metadata.content_type);
		if (!extension) {
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.SOUNDBOARD_SOUND_INVALID_FORMAT);
		}
		const metadataDurationSeconds =
			typeof metadata.duration === 'number' && Number.isFinite(metadata.duration) && metadata.duration > 0
				? metadata.duration
				: null;
		const durationSeconds = (await this.mediaService.getAudioDurationSeconds(trimmed)) ?? metadataDurationSeconds;
		if (durationSeconds == null) {
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.SOUNDBOARD_SOUND_INVALID_FORMAT);
		}
		const durationMs = Math.round(durationSeconds * 1000);
		if (durationMs < SOUNDBOARD_SOUND_MIN_DURATION_MS || durationMs > SOUNDBOARD_SOUND_MAX_DURATION_MS) {
			throw InputValidationError.fromCode('sound', ValidationErrorCodes.SOUNDBOARD_SOUND_DURATION_OUT_OF_RANGE, {
				min_ms: SOUNDBOARD_SOUND_MIN_DURATION_MS,
				max_ms: SOUNDBOARD_SOUND_MAX_DURATION_MS,
			});
		}
		const hash = soundboardUploadHash(bytes);
		const opus = await encodeSoundboardAudioAsOpus(this.mediaService, bytes);
		if (opus) {
			return {bytes: opus.bytes, extension: opus.extension, contentType: opus.contentType, durationMs, hash};
		}
		// The upload already decoded above, so this is the media proxy failing (or predating
		// /_transcode_audio). Store the upload as it came rather than refuse it, as before Opus.
		Logger.warn(
			{extension, size: bytes.length},
			'Could not encode soundboard sound as Ogg Opus; storing it as uploaded',
		);
		return {
			bytes,
			extension,
			contentType: SOUNDBOARD_SOUND_EXT_TO_MIME[extension],
			durationMs,
			hash,
		};
	}
}
