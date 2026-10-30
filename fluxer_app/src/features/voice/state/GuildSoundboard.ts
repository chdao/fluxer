// SPDX-License-Identifier: AGPL-3.0-or-later

import {Endpoints} from '@app/features/app/constants/Endpoints';
import {ResettableStates} from '@app/features/app/state/ResettableStates';
import {http} from '@app/features/platform/transport/RestTransport';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {
	buildBundledDefaultSoundboardSounds,
	resolveSoundboardSoundURL,
	type SoundboardSound,
	soundboardSoundFromWire,
	type WireSoundboardSound,
} from '@app/features/voice/utils/SoundboardSounds';
import {compare as compareSnowflakes} from '@fluxer/snowflake/src/SnowflakeUtils';
import {makeAutoObservable, runInAction} from 'mobx';

const logger = new Logger('GuildSoundboard');

const GUILD_LOAD_CONCURRENCY = 4;

type GuildSoundboardLoadStatus = 'pending' | 'loaded' | 'error';

interface GuildSoundboardListResponse {
	items: ReadonlyArray<WireSoundboardSound>;
}

export interface GuildSoundboardSoundDeletePayload {
	guild_id: string;
	sound_id: string;
}

function sortSounds(sounds: Array<SoundboardSound>): ReadonlyArray<SoundboardSound> {
	return Object.freeze(sounds.sort((a, b) => compareSnowflakes(a.soundId, b.soundId)));
}

class GuildSoundboard {
	guildSounds: Map<string, ReadonlyArray<SoundboardSound>> = new Map();
	guildLoadStatus: Map<string, GuildSoundboardLoadStatus> = new Map();
	defaultSounds: ReadonlyArray<SoundboardSound> = buildBundledDefaultSoundboardSounds();
	defaultsFetched = false;
	sendCooldownUntil = 0;
	private guildLoads: Map<string, Promise<void>> = new Map();
	private defaultsLoad: Promise<void> | null = null;

	constructor() {
		makeAutoObservable<this, 'guildLoads' | 'defaultsLoad'>(
			this,
			{guildLoads: false, defaultsLoad: false},
			{autoBind: true},
		);
	}

	getGuildSounds(guildId: string): ReadonlyArray<SoundboardSound> {
		return this.guildSounds.get(guildId) ?? [];
	}

	getGuildLoadStatus(guildId: string): GuildSoundboardLoadStatus | null {
		return this.guildLoadStatus.get(guildId) ?? null;
	}

	isGuildLoaded(guildId: string): boolean {
		return this.guildLoadStatus.get(guildId) === 'loaded';
	}

	getSound(guildId: string | null, soundId: string): SoundboardSound | null {
		if (guildId == null) {
			return this.defaultSounds.find((sound) => sound.soundId === soundId) ?? null;
		}
		return this.getGuildSounds(guildId).find((sound) => sound.soundId === soundId) ?? null;
	}

	loadGuild(guildId: string, force = false): Promise<void> {
		const inFlight = this.guildLoads.get(guildId);
		if (inFlight) return inFlight;
		if (!force && this.isGuildLoaded(guildId)) return Promise.resolve();
		this.guildLoadStatus.set(guildId, 'pending');
		const request = (async () => {
			try {
				const response = await http.get<GuildSoundboardListResponse>(Endpoints.GUILD_SOUNDBOARD_SOUNDS(guildId));
				const sounds = (response.body.items ?? []).map(soundboardSoundFromWire);
				runInAction(() => {
					this.guildSounds.set(guildId, sortSounds(sounds));
					this.guildLoadStatus.set(guildId, 'loaded');
				});
			} catch (error) {
				logger.warn('Failed to load soundboard sounds', {guildId, error});
				runInAction(() => {
					this.guildLoadStatus.set(guildId, 'error');
				});
			} finally {
				this.guildLoads.delete(guildId);
			}
		})();
		this.guildLoads.set(guildId, request);
		return request;
	}

	async loadGuilds(guildIds: ReadonlyArray<string>): Promise<void> {
		const queue = guildIds.filter((guildId) => !this.isGuildLoaded(guildId));
		const worker = async () => {
			for (let guildId = queue.shift(); guildId !== undefined; guildId = queue.shift()) {
				await this.loadGuild(guildId);
			}
		};
		await Promise.all(Array.from({length: Math.min(GUILD_LOAD_CONCURRENCY, queue.length)}, worker));
	}

	loadDefaults(): Promise<void> {
		if (this.defaultsFetched) return Promise.resolve();
		if (this.defaultsLoad) return this.defaultsLoad;
		const request = (async () => {
			try {
				const response = await http.get<ReadonlyArray<WireSoundboardSound>>(Endpoints.SOUNDBOARD_DEFAULT_SOUNDS);
				// Only keep defaults this build can actually play; an older client may not bundle a newer sound.
				const sounds = response.body
					.map(soundboardSoundFromWire)
					.filter((sound) => resolveSoundboardSoundURL(sound) != null);
				runInAction(() => {
					if (sounds.length > 0) {
						this.defaultSounds = Object.freeze(sounds);
					}
					this.defaultsFetched = true;
				});
			} catch (error) {
				logger.debug('Failed to load default soundboard sounds, keeping bundled list', {error});
			} finally {
				this.defaultsLoad = null;
			}
		})();
		this.defaultsLoad = request;
		return request;
	}

	upsertSound(wire: WireSoundboardSound): SoundboardSound | null {
		const sound = soundboardSoundFromWire(wire);
		const guildId = sound.guildId;
		if (guildId == null) return null;
		// Lists are fetched lazily; an event for a guild we never loaded is picked up by the next fetch.
		if (!this.isGuildLoaded(guildId)) return sound;
		const next = this.getGuildSounds(guildId).filter((existing) => existing.soundId !== sound.soundId);
		next.push(sound);
		this.guildSounds.set(guildId, sortSounds(next));
		return sound;
	}

	removeSound(guildId: string, soundId: string): void {
		const existing = this.guildSounds.get(guildId);
		if (!existing) return;
		this.guildSounds.set(guildId, Object.freeze(existing.filter((sound) => sound.soundId !== soundId)));
	}

	handleSoundCreate(wire: WireSoundboardSound): void {
		this.upsertSound(wire);
	}

	handleSoundUpdate(wire: WireSoundboardSound): void {
		this.upsertSound(wire);
	}

	handleSoundDelete(payload: GuildSoundboardSoundDeletePayload): void {
		this.removeSound(payload.guild_id, payload.sound_id);
	}

	handleGuildDelete(guildId: string): void {
		this.guildSounds.delete(guildId);
		this.guildLoadStatus.delete(guildId);
	}

	handleGatewayReady(): void {
		this.guildSounds.clear();
		this.guildLoadStatus.clear();
	}

	setSendCooldown(durationMs: number): void {
		this.sendCooldownUntil = Math.max(this.sendCooldownUntil, Date.now() + Math.max(0, durationMs));
	}

	reset(): void {
		this.guildSounds.clear();
		this.guildLoadStatus.clear();
		this.guildLoads.clear();
		this.defaultSounds = buildBundledDefaultSoundboardSounds();
		this.defaultsFetched = false;
		this.defaultsLoad = null;
		this.sendCooldownUntil = 0;
	}
}

const guildSoundboard = new GuildSoundboard();

ResettableStates.register(guildSoundboard, () => guildSoundboard.reset());

export default guildSoundboard;
