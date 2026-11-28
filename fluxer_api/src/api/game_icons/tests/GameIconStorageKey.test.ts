// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The storage key the API writes a game icon blob under is the one the media proxy reads: both sides test
 * against `packages/constants/fixtures/game_icons/storage_key.txt` (see the README there).
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {gameIconStorageKey} from '@app/api/game_icons/GameIconBlobs';
import {GAME_ICON_HASH_PATTERN} from '@fluxer/constants/src/GameIconConstants';
import {describe, expect, it} from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const SHARED_KEY = fs
	.readFileSync(path.join(REPO_ROOT, 'packages/constants/fixtures/game_icons/storage_key.txt'), 'utf8')
	.trimEnd();

describe('game icon storage key', () => {
	it('is_the_key_the_media_proxy_reads', () => {
		const hash = SHARED_KEY.split('/').at(-1)!;
		expect(hash).toMatch(GAME_ICON_HASH_PATTERN);
		expect(gameIconStorageKey(hash)).toBe(SHARED_KEY);
	});
});
