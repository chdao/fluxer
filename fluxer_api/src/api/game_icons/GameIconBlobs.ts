// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where game icon blobs live and when one is still needed. Stored names are content hashes, so two apps with
 * the same icon (a demo and its game) share one blob: a blob is deleted only when no row uses it. The asset
 * deletion queue checks again when it runs (`createGameIconStorageKeyCheck`), so a row written after a deletion
 * was queued still keeps its blob.
 */

import {Config} from '@app/api/Config';
import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import {GAME_ICON_RETIRED_KEEP_MS, type GameIconSource} from '@fluxer/constants/src/GameIconConstants';

const STORAGE_KEY_PATTERN = /^game-icons\/(steam)\/([0-9a-f]{16})$/;

/** `game-icons/steam/<hash>` in `Config.s3.buckets.cdn`. */
export function gameIconStorageKey(hash: string, source: GameIconSource = 'steam'): string {
	return `game-icons/${source}/${hash}`;
}

/** The media host URL viewers load, which a deletion also purges from the CDN. */
export function gameIconCdnUrl(hash: string, source: GameIconSource = 'steam'): string {
	return `${Config.endpoints.media}/game-icons/${source}/${hash}.webp`;
}

/** Whether a row retired `hash` less than `GAME_ICON_RETIRED_KEEP_MS` ago (or at an unknown time). */
function retiredAndKept(row: GameIconRow, hash: string, now: number): boolean {
	return row.retired_hash === hash && (!row.retired_at || row.retired_at.getTime() + GAME_ICON_RETIRED_KEEP_MS > now);
}

/** Whether any of `rows` serves `hash` or keeps it as a retired blob that is not yet due. */
export function gameIconBlobReferenced(hash: string, rows: ReadonlyArray<GameIconRow>, now: number): boolean {
	return rows.some((row) => row.hash === hash || retiredAndKept(row, hash, now));
}

/** Every hash `rows` still need, for checking many candidates against one partition read. */
export function gameIconHashesInUse(rows: ReadonlyArray<GameIconRow>, now: number): Set<string> {
	const hashes = new Set<string>();
	for (const row of rows) {
		if (row.hash) hashes.add(row.hash);
		if (row.retired_hash && retiredAndKept(row, row.retired_hash, now)) hashes.add(row.retired_hash);
	}
	return hashes;
}

/** Answers `true` to keep the blob a `game-icons/` key names. */
export type GameIconStorageKeyCheck = (key: string) => Promise<boolean>;

/**
 * The asset deletion queue's check for `game-icons/` keys, made when the queue runs: `true` keeps the blob, and
 * a key this module did not build is kept. One check is made per queue run: it reads a source's partition once,
 * on its first key, and answers every later key of that run from the hashes in use then (amended 2026-11-28:
 * reading the partition once per queued item made a run of N icon keys N whole-partition reads).
 */
export function createGameIconStorageKeyCheck(
	repository: Pick<GameIconRepository, 'list'> = new GameIconRepository(),
	now: () => number = () => Date.now(),
): GameIconStorageKeyCheck {
	const inUse = new Map<GameIconSource, Promise<Set<string>>>();
	return async (key) => {
		const match = STORAGE_KEY_PATTERN.exec(key);
		if (!match) return true;
		const [, source, hash] = match as unknown as [string, GameIconSource, string];
		let hashes = inUse.get(source);
		if (!hashes) {
			hashes = repository.list(source).then((rows) => gameIconHashesInUse(rows, now()));
			// A failed read is not kept, so the next key of the run reads again (and its item is retried).
			hashes.catch(() => inUse.delete(source));
			inUse.set(source, hashes);
		}
		return (await hashes).has(hash);
	};
}
