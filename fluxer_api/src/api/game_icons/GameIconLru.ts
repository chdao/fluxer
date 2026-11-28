// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import {GAME_ICON_LRU_MAX, GAME_ICON_LRU_TTL_MS, type GameIconSource} from '@fluxer/constants/src/GameIconConstants';

interface Entry {
	row: GameIconRow | null;
	expiresAt: number;
}

/**
 * The per-process cache of `game_icons` rows (spec section 6.1): at most `GAME_ICON_LRU_MAX` entries, each
 * held for `GAME_ICON_LRU_TTL_MS` from when it was set. A cached `null` means "no row", so a game nobody
 * has looked up costs one read per process per TTL, not one per validation. Another process may serve a
 * row for up to the TTL after an admin changes it; callers on this process `forget` what they write.
 */
export class GameIconLru {
	private readonly entries = new Map<string, Entry>();

	constructor(private readonly clock: () => number = Date.now) {}

	/** `undefined` when not cached (or expired); `null` when cached as "no row". */
	get(source: GameIconSource, appId: bigint): GameIconRow | null | undefined {
		const key = cacheKey(source, appId);
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		if (this.clock() >= entry.expiresAt) {
			this.entries.delete(key);
			return undefined;
		}
		// Map order is recency order: move a hit to the end.
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.row;
	}

	set(source: GameIconSource, appId: bigint, row: GameIconRow | null): void {
		const key = cacheKey(source, appId);
		this.entries.delete(key);
		this.entries.set(key, {row, expiresAt: this.clock() + GAME_ICON_LRU_TTL_MS});
		while (this.entries.size > GAME_ICON_LRU_MAX) {
			const oldest = this.entries.keys().next();
			if (oldest.done) break;
			this.entries.delete(oldest.value);
		}
	}

	forget(source: GameIconSource, appId: bigint): void {
		this.entries.delete(cacheKey(source, appId));
	}

	clear(): void {
		this.entries.clear();
	}

	/** Entries held, expired ones included until they are read or evicted. */
	get size(): number {
		return this.entries.size;
	}
}

function cacheKey(source: GameIconSource, appId: bigint): string {
	return `${source}:${appId}`;
}
