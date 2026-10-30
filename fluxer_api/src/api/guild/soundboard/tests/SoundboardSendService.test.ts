// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	type ChannelID,
	createChannelID,
	createGuildID,
	createSoundboardSoundID,
	createUserID,
	type GuildID,
	type UserID,
} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import {SoundboardSendService} from '@app/api/guild/soundboard/SoundboardSendService';
import type {SoundboardService} from '@app/api/guild/soundboard/SoundboardService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import {GuildSoundboardSound} from '@app/api/models/GuildSoundboardSound';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {SOUNDBOARD_DEFAULT_SOUNDS} from '@fluxer/constants/src/SoundboardConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {UnknownChannelError} from '@fluxer/errors/src/domains/channel/UnknownChannelError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {UnknownGuildSoundboardSoundError} from '@fluxer/errors/src/domains/guild/UnknownGuildSoundboardSoundError';
import {UserNotInVoiceError} from '@fluxer/errors/src/domains/user/UserNotInVoiceError';
import {describe, expect, test, vi} from 'vitest';

const GUILD_ID = createGuildID(1420000000000000001n);
const OTHER_GUILD_ID = createGuildID(1420000000000000002n);
const CHANNEL_ID = createChannelID(1420000000000000010n);
const SENDER_ID = createUserID(1420000000000000100n);
const LISTENER_ID = createUserID(1420000000000000101n);
const SOUND_ID = 1420000000000000500n;

const SEND_PERMISSIONS = Permissions.CONNECT | Permissions.SPEAK | Permissions.USE_SOUNDBOARD;

function makeSound(guildId: GuildID, overrides: {available?: boolean} = {}): GuildSoundboardSound {
	return new GuildSoundboardSound({
		guild_id: guildId,
		sound_id: createSoundboardSoundID(SOUND_ID),
		name: 'boop',
		volume: 0.5,
		emoji_id: null,
		emoji_name: '🔊',
		hash: '0123456789abcdef',
		extension: 'ogg',
		content_type: 'audio/ogg',
		duration_ms: 1200,
		size_bytes: 2048,
		user_id: LISTENER_ID,
		available: overrides.available ?? true,
		created_at: new Date('2026-10-01T00:00:00Z'),
		version: 1,
	});
}

interface HarnessOptions {
	channel?: {guildId: GuildID | null; type: number} | null;
	permissions?: bigint;
	voiceUserIds?: Array<UserID>;
	sounds?: Array<GuildSoundboardSound>;
	sourceGuildMember?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
	const channel = options.channel === undefined ? {guildId: GUILD_ID, type: ChannelTypes.GUILD_VOICE} : options.channel;
	const voiceUserIds = options.voiceUserIds ?? [SENDER_ID, LISTENER_ID];
	const sounds = options.sounds ?? [];
	const gateway = {
		getUserPermissions: vi.fn(async () => options.permissions ?? SEND_PERMISSIONS),
		getVoiceStatesForChannel: vi.fn(async () => ({
			voiceStates: voiceUserIds.map((userId, index) => ({
				connectionId: `connection-${index}`,
				userId: userId.toString(),
				channelId: CHANNEL_ID.toString(),
			})),
		})),
		hasGuildMember: vi.fn(async () => options.sourceGuildMember ?? true),
		dispatchPresence: vi.fn(async (_params: {userId: UserID; event: string; data: Record<string, unknown>}) => {}),
	};
	const channelRepository = {
		channelData: {findUnique: vi.fn(async () => channel)},
	};
	const soundboardService = {
		findSound: vi.fn(
			async (guildId: GuildID, soundId: bigint) =>
				sounds.find((sound) => sound.guildId === guildId && sound.id === soundId) ?? null,
		),
	};
	const service = new SoundboardSendService(
		soundboardService as unknown as SoundboardService,
		gateway as unknown as IGatewayService,
		channelRepository as unknown as ChannelRepository,
	);
	return {service, gateway, soundboardService};
}

function send(
	service: SoundboardSendService,
	params: {soundId?: bigint; sourceGuildId?: GuildID | null; channelId?: ChannelID} = {},
) {
	return service.send({
		userId: SENDER_ID,
		channelId: params.channelId ?? CHANNEL_ID,
		soundId: params.soundId ?? SOUND_ID,
		sourceGuildId: params.sourceGuildId ?? null,
	});
}

describe('SoundboardSendService', () => {
	test('fans a default sound out to everyone in the channel, including the sender', async () => {
		const {service, gateway} = createHarness({voiceUserIds: [SENDER_ID, LISTENER_ID, LISTENER_ID]});
		const defaultSound = SOUNDBOARD_DEFAULT_SOUNDS[0]!;
		await send(service, {soundId: BigInt(defaultSound.sound_id)});
		expect(gateway.dispatchPresence).toHaveBeenCalledTimes(2);
		const recipients = gateway.dispatchPresence.mock.calls.map(([call]) => call.userId);
		expect(recipients).toEqual([SENDER_ID, LISTENER_ID]);
		expect(gateway.dispatchPresence).toHaveBeenCalledWith({
			userId: SENDER_ID,
			event: 'VOICE_CHANNEL_EFFECT_SEND',
			data: {
				channel_id: CHANNEL_ID.toString(),
				guild_id: GUILD_ID.toString(),
				user_id: SENDER_ID.toString(),
				sound_id: defaultSound.sound_id,
				source_guild_id: null,
				sound_volume: 1,
				emoji_id: null,
				emoji_name: defaultSound.emoji_name,
				url: null,
				duration_ms: defaultSound.duration_ms,
				content_type: 'audio/mpeg',
			},
		});
	});

	test('plays a sound from the channel guild when no source guild is given', async () => {
		const {service, gateway, soundboardService} = createHarness({sounds: [makeSound(GUILD_ID)]});
		await send(service);
		expect(soundboardService.findSound).toHaveBeenCalledWith(GUILD_ID, SOUND_ID);
		expect(gateway.hasGuildMember).not.toHaveBeenCalled();
		const [[firstCall]] = gateway.dispatchPresence.mock.calls;
		expect(firstCall.data).toMatchObject({
			sound_id: SOUND_ID.toString(),
			source_guild_id: GUILD_ID.toString(),
			sound_volume: 0.5,
			emoji_name: '🔊',
			duration_ms: 1200,
			content_type: 'audio/ogg',
		});
		expect(firstCall.data['url']).toMatch(new RegExp(`/soundboard-sounds/${GUILD_ID}/0123456789abcdef\\.ogg$`));
	});

	test.each([
		['CONNECT', Permissions.CONNECT],
		['SPEAK', Permissions.SPEAK],
		['USE_SOUNDBOARD', Permissions.USE_SOUNDBOARD],
	])('requires %s in the channel', async (_name, missing) => {
		const {service, gateway} = createHarness({permissions: SEND_PERMISSIONS & ~missing});
		await expect(send(service, {soundId: 1n})).rejects.toBeInstanceOf(MissingPermissionsError);
		expect(gateway.dispatchPresence).not.toHaveBeenCalled();
	});

	test('rejects senders who are not connected to the channel', async () => {
		const {service, gateway} = createHarness({voiceUserIds: [LISTENER_ID]});
		await expect(send(service, {soundId: 1n})).rejects.toBeInstanceOf(UserNotInVoiceError);
		expect(gateway.dispatchPresence).not.toHaveBeenCalled();
	});

	test('rejects unknown and private channels', async () => {
		await expect(send(createHarness({channel: null}).service)).rejects.toBeInstanceOf(UnknownChannelError);
		await expect(
			send(createHarness({channel: {guildId: null, type: ChannelTypes.GUILD_VOICE}}).service),
		).rejects.toBeInstanceOf(UnknownChannelError);
	});

	test('rejects channels that are not voice channels', async () => {
		const {service} = createHarness({channel: {guildId: GUILD_ID, type: ChannelTypes.GUILD_TEXT}});
		const error = await send(service, {soundId: 1n}).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(InputValidationError);
		expect((error as InputValidationError).data).toMatchObject({
			errors: [{path: 'channel_id', code: ValidationErrorCodes.CHANNEL_MUST_BE_VOICE}],
		});
	});

	test('requires USE_EXTERNAL_SOUNDS for sounds from another guild', async () => {
		const {service, gateway} = createHarness({sounds: [makeSound(OTHER_GUILD_ID)]});
		await expect(send(service, {sourceGuildId: OTHER_GUILD_ID})).rejects.toBeInstanceOf(MissingPermissionsError);
		expect(gateway.dispatchPresence).not.toHaveBeenCalled();
	});

	test('requires membership in the source guild for external sounds', async () => {
		const {service, gateway} = createHarness({
			permissions: SEND_PERMISSIONS | Permissions.USE_EXTERNAL_SOUNDS,
			sounds: [makeSound(OTHER_GUILD_ID)],
			sourceGuildMember: false,
		});
		await expect(send(service, {sourceGuildId: OTHER_GUILD_ID})).rejects.toBeInstanceOf(
			UnknownGuildSoundboardSoundError,
		);
		expect(gateway.hasGuildMember).toHaveBeenCalledWith({guildId: OTHER_GUILD_ID, userId: SENDER_ID});
		expect(gateway.dispatchPresence).not.toHaveBeenCalled();
	});

	test('plays external sounds for members with USE_EXTERNAL_SOUNDS', async () => {
		const {service, gateway} = createHarness({
			permissions: SEND_PERMISSIONS | Permissions.USE_EXTERNAL_SOUNDS,
			sounds: [makeSound(OTHER_GUILD_ID)],
		});
		await send(service, {sourceGuildId: OTHER_GUILD_ID});
		expect(gateway.dispatchPresence).toHaveBeenCalledTimes(2);
		const [[firstCall]] = gateway.dispatchPresence.mock.calls;
		expect(firstCall.data).toMatchObject({
			guild_id: GUILD_ID.toString(),
			source_guild_id: OTHER_GUILD_ID.toString(),
		});
	});

	test('does not treat a default sound id as a default when a source guild is given', async () => {
		const {service} = createHarness({permissions: SEND_PERMISSIONS | Permissions.USE_EXTERNAL_SOUNDS});
		await expect(send(service, {soundId: 1n, sourceGuildId: OTHER_GUILD_ID})).rejects.toBeInstanceOf(
			UnknownGuildSoundboardSoundError,
		);
	});

	test('rejects unknown and unavailable sounds', async () => {
		await expect(send(createHarness().service)).rejects.toBeInstanceOf(UnknownGuildSoundboardSoundError);
		const {service, gateway} = createHarness({sounds: [makeSound(GUILD_ID, {available: false})]});
		await expect(send(service)).rejects.toBeInstanceOf(UnknownGuildSoundboardSoundError);
		expect(gateway.dispatchPresence).not.toHaveBeenCalled();
	});

	test('keeps delivering when one recipient fails', async () => {
		const {service, gateway} = createHarness();
		gateway.dispatchPresence.mockRejectedValueOnce(new Error('gateway down'));
		await send(service, {soundId: 1n});
		expect(gateway.dispatchPresence).toHaveBeenCalledTimes(2);
	});
});
