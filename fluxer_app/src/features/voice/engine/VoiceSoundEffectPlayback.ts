// SPDX-License-Identifier: AGPL-3.0-or-later

import {wrapDesktopLocalResourceURL} from '@app/features/messaging/utils/DesktopResourceUrl';
import {Logger} from '@app/features/platform/utils/AppLogger';
import Sound from '@app/features/ui/state/Sound';
import {
	getVoiceEngineV2SnapshotFromMediaEngine,
	setVoiceEngineV2ParticipantAudioLevelSpeaking,
} from '@app/features/voice/engine/VoiceMediaEngineBridge';
import {resolveAudioContextConstructor} from '@app/features/voice/engine/VoiceSharedAudioContext';
import {selectVoiceEngineV2AppParticipants} from '@app/features/voice/engine/v2/VoiceEngineV2AppSelectors';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {decodeAudioDataWithOpusFallback} from '@app/features/voice/utils/OggOpusDecode';

const logger = new Logger('VoiceSoundEffectPlayback');

const BUFFER_CACHE_LIMIT = 32;
const SPEAKING_RELEASE_PADDING_MS = 80;
const IDENTITY_RE = /^user_(\d+)(?:_(.+))?$/;
const MAX_MASTER_VOLUME_PERCENT = 200;
const MAX_GAIN = 3;

interface PlayBufferParams {
	buffer: AudioBuffer;
	gain: number;
	speakingUserId?: string;
	durationMs?: number;
}

// Shared by entrance sounds and the soundboard: one AudioContext routed to the voice output device,
// a small decoded-buffer LRU, and the fake speaking ring on the participant who triggered the sound.
class VoiceSoundEffectPlayback {
	private audioContext: AudioContext | null = null;
	private bufferCache: Map<string, AudioBuffer> = new Map();
	private speakingTimers: Map<string, NodeJS.Timeout> = new Map();
	private activeSourceCounts: Map<string, number> = new Map();
	private lastAppliedSinkId: string | null = null;

	ensureContext(): AudioContext | null {
		if (typeof window === 'undefined') return null;
		if (this.audioContext && this.audioContext.state !== 'closed') {
			if (this.audioContext.state === 'suspended') {
				void this.audioContext.resume().catch((error) => {
					logger.debug('Sound effect AudioContext resume rejected', {error});
				});
			}
			return this.audioContext;
		}
		const Ctor = resolveAudioContextConstructor();
		if (!Ctor) return null;
		try {
			this.audioContext = new Ctor({latencyHint: 'interactive'});
			this.lastAppliedSinkId = null;
			return this.audioContext;
		} catch (error) {
			logger.warn('Failed to create AudioContext', {error});
			return null;
		}
	}

	async fetchBuffer(url: string, cacheKey: string): Promise<AudioBuffer | null> {
		const cached = this.bufferCache.get(cacheKey);
		if (cached) {
			this.bufferCache.delete(cacheKey);
			this.bufferCache.set(cacheKey, cached);
			return cached;
		}
		const ctx = this.ensureContext();
		if (!ctx) return null;
		try {
			const response = await fetch(wrapDesktopLocalResourceURL(url), {cache: 'force-cache'});
			if (!response.ok) {
				logger.warn('Sound effect fetch failed', {url, status: response.status});
				return null;
			}
			const bytes = await response.arrayBuffer();
			const buffer = await decodeAudioDataWithOpusFallback(ctx, bytes, (error) => {
				logger.info('Native Ogg decode failed; decoding with the wasm Opus decoder', {url, error});
			});
			this.bufferCache.set(cacheKey, buffer);
			while (this.bufferCache.size > BUFFER_CACHE_LIMIT) {
				const firstKey = this.bufferCache.keys().next().value;
				if (!firstKey) break;
				this.bufferCache.delete(firstKey);
			}
			return buffer;
		} catch (error) {
			logger.warn('Sound effect decode failed', {url, error});
			return null;
		}
	}

	getMasterVolumeMultiplier(): number {
		return Math.max(0, Math.min(MAX_MASTER_VOLUME_PERCENT, Sound.getMasterVolume())) / 100;
	}

	getOutputVolumeMultiplier(): number {
		return VoiceSettings.getOutputVolume() / 100;
	}

	clampGain(value: number): number {
		return Math.max(0, Math.min(MAX_GAIN, value));
	}

	private findParticipantIdentities(userId: string): Array<string> {
		const snapshot = getVoiceEngineV2SnapshotFromMediaEngine();
		if (!snapshot) return [];
		const identities: Array<string> = [];
		for (const {identity} of selectVoiceEngineV2AppParticipants(snapshot).participants) {
			const match = IDENTITY_RE.exec(identity);
			if (match && match[1] === userId) {
				identities.push(identity);
			}
		}
		return identities;
	}

	private setSpeakingFor(userId: string, speaking: boolean): void {
		for (const identity of this.findParticipantIdentities(userId)) {
			setVoiceEngineV2ParticipantAudioLevelSpeaking(identity, speaking);
		}
	}

	private scheduleSpeakingRelease(userId: string, durationMs: number): void {
		const existing = this.speakingTimers.get(userId);
		if (existing) clearTimeout(existing);
		const timer = setTimeout(() => {
			this.speakingTimers.delete(userId);
			this.activeSourceCounts.delete(userId);
			this.setSpeakingFor(userId, false);
		}, Math.max(0, durationMs) + SPEAKING_RELEASE_PADDING_MS);
		this.speakingTimers.set(userId, timer);
	}

	private releaseSpeaking(userId: string): void {
		const remaining = (this.activeSourceCounts.get(userId) ?? 1) - 1;
		if (remaining > 0) {
			this.activeSourceCounts.set(userId, remaining);
			return;
		}
		this.activeSourceCounts.delete(userId);
		const timer = this.speakingTimers.get(userId);
		if (timer) {
			clearTimeout(timer);
			this.speakingTimers.delete(userId);
		}
		this.setSpeakingFor(userId, false);
	}

	private applyOutputDevice(ctx: AudioContext): void {
		const deviceId = VoiceSettings.getOutputDeviceId();
		const sinkId = !deviceId || deviceId === 'default' ? '' : deviceId;
		if (sinkId === this.lastAppliedSinkId) return;
		if (sinkId === '' && this.lastAppliedSinkId === null) return;
		const sinkableContext = ctx as AudioContext & {setSinkId?: (sinkId: string) => Promise<void>};
		if (typeof sinkableContext.setSinkId !== 'function') return;
		const previousSinkId = this.lastAppliedSinkId;
		this.lastAppliedSinkId = sinkId;
		void sinkableContext.setSinkId(sinkId).catch((error) => {
			this.lastAppliedSinkId = previousSinkId;
			logger.debug('Failed to apply output device to sound effect context', {sinkId, error});
		});
	}

	prepareOutput(): AudioContext | null {
		const ctx = this.ensureContext();
		if (ctx) this.applyOutputDevice(ctx);
		return ctx;
	}

	play({buffer, gain, speakingUserId, durationMs}: PlayBufferParams): boolean {
		const ctx = this.prepareOutput();
		if (!ctx) return false;
		try {
			const source = ctx.createBufferSource();
			source.buffer = buffer;
			const gainNode = ctx.createGain();
			gainNode.gain.value = this.clampGain(gain);
			source.connect(gainNode).connect(ctx.destination);
			if (speakingUserId) {
				this.activeSourceCounts.set(speakingUserId, (this.activeSourceCounts.get(speakingUserId) ?? 0) + 1);
				this.setSpeakingFor(speakingUserId, true);
				this.scheduleSpeakingRelease(speakingUserId, durationMs ?? buffer.duration * 1000);
				source.onended = () => this.releaseSpeaking(speakingUserId);
			}
			source.start();
			return true;
		} catch (error) {
			logger.warn('Failed to play sound effect', {speakingUserId, error});
			if (speakingUserId) this.releaseSpeaking(speakingUserId);
			return false;
		}
	}
}

const voiceSoundEffectPlayback = new VoiceSoundEffectPlayback();

export default voiceSoundEffectPlayback;
