// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GatewayHandlerContext} from '@app/features/gateway/events/EventRouter';
import GuildSoundboard, {type GuildSoundboardSoundDeletePayload} from '@app/features/voice/state/GuildSoundboard';
import type {WireSoundboardSound} from '@app/features/voice/utils/SoundboardSounds';

export function handleGuildSoundboardSoundCreate(data: WireSoundboardSound, _context: GatewayHandlerContext): void {
	GuildSoundboard.handleSoundCreate(data);
}

export function handleGuildSoundboardSoundUpdate(data: WireSoundboardSound, _context: GatewayHandlerContext): void {
	GuildSoundboard.handleSoundUpdate(data);
}

export function handleGuildSoundboardSoundDelete(
	data: GuildSoundboardSoundDeletePayload,
	_context: GatewayHandlerContext,
): void {
	GuildSoundboard.handleSoundDelete(data);
}
