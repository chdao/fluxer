// SPDX-License-Identifier: AGPL-3.0-or-later

import Channels from '@app/features/channel/state/Channels';
import Guilds from '@app/features/guild/state/Guilds';
import GuildMembers from '@app/features/member/state/GuildMembers';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {resolvePresenceStatus, resolveVoiceConnectionProjection} from '@app/features/platform/utils/DesktopTrayBridge';
import {getElectronAPI, isDesktop} from '@app/features/ui/utils/NativeUtils';
import type {User} from '@app/features/user/models/User';
import Users from '@app/features/user/state/Users';
import * as AvatarUtils from '@app/features/user/utils/AvatarUtils';
import * as NicknameUtils from '@app/features/user/utils/NicknameUtils';
import {resolveVoiceParticipantDisplayState} from '@app/features/voice/components/VoiceParticipantDisplayState';
import VoiceRuntime from '@app/features/voice/engine/VoiceRuntime';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import {isParticipantVoicePermissionMuted} from '@app/features/voice/utils/VoicePermissionUtils';
import type {VoiceStatusConnectionState, VoiceStatusParticipant, VoiceStatusPayload} from '@app/types/electron.d';
import {ME} from '@fluxer/constants/src/AppConstants';
import {channelNamePlainText} from '@fluxer/schema/src/primitives/ChannelNameEmoji';
import {compareStructural, reaction} from 'mobx';

const logger = new Logger('DesktopVoiceStatusBridge');

function toAbsoluteUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		return new URL(url, window.location.href).href;
	} catch {
		return null;
	}
}

function resolveAvatarUrl(user: User, guildId: string | null): string | null {
	const member = guildId ? GuildMembers.getMember(guildId, user.id) : null;
	if (guildId && member) {
		return toAbsoluteUrl(
			AvatarUtils.getGuildMemberDisplayAvatarURL({
				guildId,
				user,
				memberAvatar: member.avatar,
				avatarUnset: member.isAvatarUnset(),
				animated: false,
			}),
		);
	}
	return toAbsoluteUrl(AvatarUtils.getUserAvatarURL(user, false));
}

function compareParticipants(a: VoiceStatusParticipant, b: VoiceStatusParticipant): number {
	if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
	const byName = a.displayName.localeCompare(b.displayName);
	return byName !== 0 ? byName : a.userId.localeCompare(b.userId);
}

function resolveConnectionState(connection: {
	connected: boolean;
	connecting: boolean;
	reconnecting: boolean;
}): VoiceStatusConnectionState {
	if (connection.connected) return 'connected';
	if (connection.reconnecting) return 'reconnecting';
	if (connection.connecting) return 'connecting';
	return 'disconnected';
}

function buildVoiceStatus(): VoiceStatusPayload {
	VoiceRuntime.getMobxSnapshot();
	const voiceConnection = resolveVoiceConnectionProjection();
	const connectionState = resolveConnectionState(voiceConnection);
	const currentUserId = Users.currentUser?.id ?? null;
	const selfMute = LocalVoiceState.getSelfMute();
	const selfDeaf = LocalVoiceState.getSelfDeaf();
	const selfVideo = LocalVoiceState.getSelfVideo();
	const selfStream = LocalVoiceState.getSelfStream();
	const status = {
		connectionState,
		connected: voiceConnection.connected,
		selfUserId: currentUserId,
		presenceStatus: resolvePresenceStatus() ?? null,
		selfMute,
		selfDeaf,
		selfVideo,
		selfStream,
	};
	const channelId = voiceConnection.channelId;
	if (connectionState === 'disconnected' || !channelId) {
		return {...status, channel: null};
	}
	const guildId = voiceConnection.guildId ?? null;
	const localConnectionId = VoiceRuntime.connectionId;
	const voiceStates = VoiceRuntime.getAllVoiceStatesInChannel(guildId ?? ME, channelId);
	const byUser = new Map<string, VoiceStatusParticipant>();
	for (const connectionKey in voiceStates) {
		const voiceState = voiceStates[connectionKey];
		if (!voiceState) continue;
		const userId = voiceState.user_id;
		const isSelf = userId === currentUserId;
		const connectionId = voiceState.connection_id ?? '';
		const isLocalConnection = isSelf && connectionId === localConnectionId;
		const display = resolveVoiceParticipantDisplayState({
			participant: VoiceRuntime.getParticipantByUserIdAndConnectionId(userId, connectionId),
			voiceState,
			isLocalConnection,
			localSelfMute: selfMute,
			localSelfDeaf: selfDeaf,
			localSelfVideo: selfVideo,
			localSelfStream: selfStream,
			permissionMuted: isParticipantVoicePermissionMuted({voiceState, guildId, channelId, isCurrentUser: isSelf}),
		});
		const existing = byUser.get(userId);
		// A user can join from several devices; activity is OR-ed across them, while
		// mute/deaf come from this client's own connection when it is one of them.
		if (existing && !isLocalConnection) {
			existing.speaking ||= display.speaking;
			existing.cameraOn ||= display.cameraOn;
			existing.streaming ||= display.streaming;
			continue;
		}
		const user = Users.getUser(userId);
		byUser.set(userId, {
			userId,
			username: user?.username ?? '',
			displayName: user ? NicknameUtils.getNickname(user, guildId, channelId) : userId,
			avatarUrl: user ? resolveAvatarUrl(user, guildId) : null,
			isSelf,
			speaking: display.speaking || (existing?.speaking ?? false),
			selfMute: display.selfMute,
			selfDeaf: display.selfDeaf,
			serverMute: display.guildMute,
			serverDeaf: display.guildDeaf,
			cameraOn: display.cameraOn || (existing?.cameraOn ?? false),
			streaming: display.streaming || (existing?.streaming ?? false),
		});
	}
	return {
		...status,
		channel: {
			guildId,
			guildName: guildId ? (Guilds.getGuild(guildId)?.name ?? null) : null,
			channelId,
			channelName: plainChannelName(Channels.getChannel(channelId)?.name),
			participants: Array.from(byUser.values()).sort(compareParticipants),
		},
	};
}

/** Companion apps get channel names as plain text: custom emoji tokens become `:name:`. */
function plainChannelName(name: string | null | undefined): string | null {
	return name == null ? null : channelNamePlainText(name);
}

export function initializeDesktopVoiceStatusBridge(): (() => void) | null {
	if (!isDesktop()) return null;
	const electronApi = getElectronAPI();
	if (!electronApi?.setVoiceStatus || !electronApi.getVoiceStatusApiSettings) return null;
	let disposed = false;
	let disposeReaction: (() => void) | null = null;
	const apply = (enabled: boolean) => {
		if (disposed) return;
		if (!enabled) {
			disposeReaction?.();
			disposeReaction = null;
			return;
		}
		if (disposeReaction) return;
		disposeReaction = reaction(buildVoiceStatus, (status) => electronApi.setVoiceStatus?.(status), {
			fireImmediately: true,
			equals: compareStructural,
			name: 'DesktopVoiceStatusBridge-state',
		});
	};
	const disposeSettingsListener = electronApi.onVoiceStatusApiSettingsChanged?.((settings) => apply(settings.enabled));
	void electronApi
		.getVoiceStatusApiSettings()
		.then((settings) => apply(settings.enabled))
		.catch((error) => {
			logger.warn('Failed to query desktop voice status API state', error);
		});
	return () => {
		disposed = true;
		disposeSettingsListener?.();
		disposeReaction?.();
	};
}
