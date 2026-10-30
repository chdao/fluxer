// SPDX-License-Identifier: AGPL-3.0-or-later

import StreamerMode from '@app/features/streamer_mode/state/StreamerMode';
import {getEffectiveAudioState} from '@app/features/voice/engine/VoiceEffectiveAudioState';
import VoiceSoundEffectPlayback from '@app/features/voice/engine/VoiceSoundEffectPlayback';
import SoundboardListenerPrefs from '@app/features/voice/state/SoundboardListenerPrefs';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {
	getSoundboardSoundCacheKey,
	resolveSoundboardSoundURL,
	type SoundboardSound,
} from '@app/features/voice/utils/SoundboardSounds';

type PlayableSoundboardSound = Pick<SoundboardSound, 'soundId' | 'guildId' | 'url' | 'volume' | 'durationMs'>;

class SoundboardPlaybackEngine {
	canPlayForListener(senderUserId: string): boolean {
		if (!VoiceSettings.getSoundboardSoundsEnabled()) return false;
		if (SoundboardListenerPrefs.isMuted(senderUserId)) return false;
		if (getEffectiveAudioState().effectiveDeaf) return false;
		if (StreamerMode.shouldDisableSounds) return false;
		return true;
	}

	private getGain(sound: PlayableSoundboardSound): number {
		return (
			sound.volume *
			(VoiceSettings.getSoundboardVolume() / 100) *
			VoiceSoundEffectPlayback.getOutputVolumeMultiplier() *
			VoiceSoundEffectPlayback.getMasterVolumeMultiplier()
		);
	}

	async fetchBuffer(sound: PlayableSoundboardSound): Promise<AudioBuffer | null> {
		const url = resolveSoundboardSoundURL(sound);
		if (!url) return null;
		return VoiceSoundEffectPlayback.fetchBuffer(url, getSoundboardSoundCacheKey(sound));
	}

	async play(params: {senderUserId: string; sound: PlayableSoundboardSound}): Promise<boolean> {
		const {senderUserId, sound} = params;
		if (!this.canPlayForListener(senderUserId)) return false;
		if (!VoiceSoundEffectPlayback.prepareOutput()) return false;
		const buffer = await this.fetchBuffer(sound);
		if (!buffer || !this.canPlayForListener(senderUserId)) return false;
		return VoiceSoundEffectPlayback.play({
			buffer,
			gain: this.getGain(sound),
			speakingUserId: senderUserId,
			durationMs: sound.durationMs,
		});
	}

	// Local-only preview: ignores the soundboard on/off switch so people can audition sounds before sending.
	async preview(sound: PlayableSoundboardSound): Promise<boolean> {
		const buffer = await this.fetchBuffer(sound);
		if (!buffer) return false;
		return VoiceSoundEffectPlayback.play({buffer, gain: this.getGain(sound)});
	}
}

const instance = new SoundboardPlaybackEngine();

export default instance;
