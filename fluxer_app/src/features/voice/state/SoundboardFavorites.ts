// SPDX-License-Identifier: AGPL-3.0-or-later

import {dedupeBoundedIds} from '@app/features/emoji/state/UsageFrecency';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import {makeSyncedField} from '@app/features/user/state/SyncedField';
import type {SoundboardSound} from '@app/features/voice/utils/SoundboardSounds';
import {SoundboardPickerStateSchema} from '@fluxer/schema/src/gen/fluxer/user/preferences/v1/pickers_pb';
import {makeAutoObservable} from 'mobx';

const logger = new Logger('SoundboardFavorites');

export const MAX_FAVORITE_SOUNDS = 100;
const DEFAULT_SOUND_KEY_PREFIX = 'default';
const SNOWFLAKE_PATTERN = /^\d{1,20}$/;
const MAX_SOUND_ID_LENGTH = 64;

export interface SoundboardFavoriteKey {
	guildId: string | null;
	soundId: string;
}

export function getSoundboardFavoriteKey(sound: Pick<SoundboardSound, 'guildId' | 'soundId'>): string {
	return `${sound.guildId ?? DEFAULT_SOUND_KEY_PREFIX}:${sound.soundId}`;
}

export function parseSoundboardFavoriteKey(key: string): SoundboardFavoriteKey | null {
	const separator = key.indexOf(':');
	if (separator <= 0) return null;
	const scope = key.slice(0, separator);
	const soundId = key.slice(separator + 1);
	if (!soundId || soundId.length > MAX_SOUND_ID_LENGTH || soundId.includes(':')) return null;
	if (scope === DEFAULT_SOUND_KEY_PREFIX) return {guildId: null, soundId};
	if (!SNOWFLAKE_PATTERN.test(scope) || !SNOWFLAKE_PATTERN.test(soundId)) return null;
	return {guildId: scope, soundId};
}

function sanitizeFavoriteKeys(keys: ReadonlyArray<string>): Array<string> {
	return dedupeBoundedIds(
		keys.filter((key) => parseSoundboardFavoriteKey(key) != null),
		MAX_FAVORITE_SOUNDS,
	);
}

class SoundboardFavorites {
	favoriteSoundKeys: Array<string> = [];
	private _favoriteSet: Set<string> = new Set();

	constructor() {
		makeAutoObservable<SoundboardFavorites, '_favoriteSet'>(this, {_favoriteSet: false}, {autoBind: true});
		initializeStore(this, () => this.initPersistence());
	}

	private async initPersistence(): Promise<void> {
		await makeSyncedField(this, {
			field: 'soundboardPicker',
			schema: SoundboardPickerStateSchema,
			persist: ['favoriteSoundKeys'],
			toMessage: (s) => ({favoriteSoundKeys: [...s.favoriteSoundKeys]}),
			applyMessage: (s, m) => {
				s.favoriteSoundKeys = sanitizeFavoriteKeys(m.favoriteSoundKeys);
				s._favoriteSet = new Set(s.favoriteSoundKeys);
			},
		});
		this._favoriteSet = new Set(this.favoriteSoundKeys);
	}

	isFavorite(sound: Pick<SoundboardSound, 'guildId' | 'soundId'>): boolean {
		void this.favoriteSoundKeys.length;
		return this._favoriteSet.has(getSoundboardFavoriteKey(sound));
	}

	toggleFavorite(sound: Pick<SoundboardSound, 'guildId' | 'soundId'>): void {
		const key = getSoundboardFavoriteKey(sound);
		if (this._favoriteSet.has(key)) {
			this._favoriteSet.delete(key);
			const index = this.favoriteSoundKeys.indexOf(key);
			if (index > -1) this.favoriteSoundKeys.splice(index, 1);
			return;
		}
		if (this.favoriteSoundKeys.length >= MAX_FAVORITE_SOUNDS) {
			logger.warn(`Favorite sound limit of ${MAX_FAVORITE_SOUNDS} reached; ignoring ${key}`);
			return;
		}
		this._favoriteSet.add(key);
		this.favoriteSoundKeys.push(key);
	}

	getFavoriteKeys(): ReadonlyArray<SoundboardFavoriteKey> {
		const keys: Array<SoundboardFavoriteKey> = [];
		for (const key of this.favoriteSoundKeys) {
			const parsed = parseSoundboardFavoriteKey(key);
			if (parsed) keys.push(parsed);
		}
		return keys;
	}
}

export default new SoundboardFavorites();
