// SPDX-License-Identifier: AGPL-3.0-or-later

import StreamerMode from '@app/features/streamer_mode/state/StreamerMode';
import Sound from '@app/features/ui/state/Sound';
import {getEffectiveAudioState} from '@app/features/voice/engine/VoiceEffectiveAudioState';
import VoiceSoundEffectPlayback from '@app/features/voice/engine/VoiceSoundEffectPlayback';
import EntranceSoundListenerPrefs from '@app/features/voice/state/EntranceSoundListenerPrefs';
import VoiceRegionTeleport from '@app/features/voice/state/VoiceRegionTeleport';

interface PlayParams {
	userId: string;
	hash: string;
	url: string;
	durationMs: number;
}

class EntranceSoundPlaybackEngine {
	async play(params: PlayParams): Promise<void> {
		const {userId, hash, url, durationMs} = params;
		if (VoiceRegionTeleport.shouldSuppressRejoinSounds()) return;
		if (EntranceSoundListenerPrefs.isMuted(userId)) return;
		if (getEffectiveAudioState().effectiveDeaf) return;
		if (StreamerMode.shouldDisableSounds) return;
		if (!Sound.getSoundEnabled()) return;
		if (!VoiceSoundEffectPlayback.prepareOutput()) return;
		const buffer = await this.fetchBuffer(url, hash);
		if (!buffer) return;
		const listenerVolumePct = EntranceSoundListenerPrefs.getVolume(userId);
		VoiceSoundEffectPlayback.play({
			buffer,
			gain:
				(listenerVolumePct / 100) *
				VoiceSoundEffectPlayback.getOutputVolumeMultiplier() *
				VoiceSoundEffectPlayback.getMasterVolumeMultiplier(),
			speakingUserId: userId,
			durationMs,
		});
	}

	playPreview(buffer: AudioBuffer): void {
		VoiceSoundEffectPlayback.play({buffer, gain: VoiceSoundEffectPlayback.getOutputVolumeMultiplier()});
	}

	async fetchBuffer(url: string, hash: string): Promise<AudioBuffer | null> {
		return VoiceSoundEffectPlayback.fetchBuffer(url, `entrance:${hash}`);
	}
}

const instance = new EntranceSoundPlaybackEngine();

declare global {
	interface Window {
		_entranceSoundPlaybackEngine?: EntranceSoundPlaybackEngine;
	}
}

if (typeof window !== 'undefined') {
	window._entranceSoundPlaybackEngine = instance;
}

export default instance;
