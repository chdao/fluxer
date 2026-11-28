// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where game icon and cover blobs live and when one is still needed. Icons and covers share one path family and
 * one hash space (`game-icons/<source>/<hash>`), so "in use" is checked against both kinds of every row. Stored
 * names are content hashes, so two apps with the same icon (a demo and its game) share one blob: a blob is
 * deleted only when no row uses it, as an icon or as a cover. The asset
 * deletion queue checks again when it runs (`createGameIconStorageKeyCheck`), so a row written after a deletion
 * was queued still keeps its blob.
 */

import {Config} from '@app/api/Config';
import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import {GAME_ICON_RETIRED_KEEP_MS, type GameIconSource} from '@fluxer/constants/src/GameIconConstants';

const STORAGE_KEY_PATTERN = /^game-icons\/(steam)\/([0-9a-f]{16})$/;

/** `game-icons/steam/<hash>` in `Config.s3.buckets.cdn`, for an icon and a cover alike. */
export function gameIconStorageKey(hash: string, source: GameIconSource = 'steam'): string {
	return `game-icons/${source}/${hash}`;
}

/** The media host URL viewers load, which a deletion also purges from the CDN. */
export function gameIconCdnUrl(hash: string, source: GameIconSource = 'steam'): string {
	return `${Config.endpoints.media}/game-icons/${source}/${hash}.webp`;
}

/** Whether a retired blob retired at `retiredAt` is kept: less than `GAME_ICON_RETIRED_KEEP_MS` ago, or unknown. */
function keptSince(retiredAt: Date | null | undefined, now: number): boolean {
	return !retiredAt || retiredAt.getTime() + GAME_ICON_RETIRED_KEEP_MS > now;
}

/**
 * Every hash one row still needs: the icon and cover it serves, and its retired icon and cover not yet due. A
 * cover column is read whatever the state (a row an older API blocked may still name one), so a blob is never
 * thought free while a row names it; the sweep clears such a stale cover first.
 */
function rowHashes(row: GameIconRow, now: number): Array<string> {
	const hashes: Array<string> = [];
	if (row.hash) hashes.push(row.hash);
	if (row.cover_hash) hashes.push(row.cover_hash);
	if (row.retired_hash && keptSince(row.retired_at, now)) hashes.push(row.retired_hash);
	if (row.retired_cover_hash && keptSince(row.retired_cover_at, now)) hashes.push(row.retired_cover_hash);
	return hashes;
}

/** Whether any of `rows` serves `hash` (as an icon or a cover) or keeps it as a retired blob not yet due. */
export function gameIconBlobReferenced(hash: string, rows: ReadonlyArray<GameIconRow>, now: number): boolean {
	return rows.some((row) => rowHashes(row, now).includes(hash));
}

/** Every hash `rows` still need, for checking many candidates against one partition read. */
export function gameIconHashesInUse(rows: ReadonlyArray<GameIconRow>, now: number): Set<string> {
	const hashes = new Set<string>();
	for (const row of rows) for (const hash of rowHashes(row, now)) hashes.add(hash);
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
