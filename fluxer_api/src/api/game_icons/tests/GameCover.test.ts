// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Game covers (charles/fluxer-native#1523): the top square of Steam's library capsule, fetched with the icon,
 * under the same lock and budgets, stored next to it and handled like it. Steam is `FakeSteam` throughout and
 * answers from the recorded fixtures; nothing here opens a socket.
 */

import {createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {encodeGameCover} from '@app/api/game_icons/GameIconEncoder';
import {gameIconStorageKey} from '@app/api/game_icons/GameIconService';
import {
	buildCoverUrl,
	GameIconUrlRefused,
	STEAM_COVER_HOSTS,
	STEAM_IMAGE_REQUEST_TIMEOUT_MS,
	SteamIconFetcher,
	type SteamRequestKind,
} from '@app/api/game_icons/SteamIconFetcher';
import {
	allRequestedSteamUrls,
	FakeSteamMedia,
	FakeSteamUnfurler,
	HADES_APP_ID,
	HADES_LIBRARY_CAPSULE,
	isCoverUrl,
	jsonAnswer,
	loadSteamFixture,
	loadSteamPicture,
	metadataFor,
	testImage,
} from '@app/api/game_icons/tests/FakeSteam';
import {
	coverRequests,
	createServiceKit,
	expectedCoverHash,
	iconRequests,
	iconRow,
	RecordingLogger,
	type ServiceKit,
	serialiseLogEntry,
	steamAnswersIconFor,
	steamCoverBytes,
	withCommunityIcon,
} from '@app/api/game_icons/tests/GameIconServiceKit';
import {
	GAME_COVER_SOURCE_MAX_BYTES,
	GAME_COVER_STORED_EDGE,
	GAME_COVER_VALIDATION_WAIT_MS,
	GAME_ICON_BUDGET_EMPTY_RETRY_MS,
	GAME_ICON_FAILED_MAX_MS,
	GAME_ICON_OK_RECHECK_MS,
	GAME_ICON_RETIRED_KEEP_MS,
	GAME_ICON_STEAM_REQUESTS_PER_MINUTE,
	GAME_ICON_VALIDATION_BUDGET_MS,
	STEAM_ALLOWED_HOSTS,
	STEAM_IMAGE_HOST,
} from '@fluxer/constants/src/GameIconConstants';
import {ExplicitContentCannotBeSentError} from '@fluxer/errors/src/domains/moderation/ExplicitContentCannotBeSentError';
import sharp from 'sharp';
import {afterAll, afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const MINUTE_MS = 60_000;
const START = Date.UTC(2026, 10, 28);
const HADES = BigInt(HADES_APP_ID);
const CS2_APP_ID = 730;
const ALICE = createUserID(900_000_000_000_000_101n);
const HASHED_CAPSULE = `${'0123456789'.repeat(4)}/library_600x900.jpg`;
const LOCK = `game_icon:steam:${HADES_APP_ID}`;
const logger = new RecordingLogger();

/** The Hades answer with its `library_capsule` replaced (`undefined` removes it). */
function withLibraryCapsule(capsule: unknown): Record<string, unknown> {
	const stored = loadSteamFixture('steam_getitems_1145360.json').response.store_items[0]!;
	const assets = {...(stored.assets as Record<string, unknown>), library_capsule: capsule};
	if (capsule === undefined) delete assets.library_capsule;
	return {assets};
}

/**
 * A first validation, then the stored answer once its cover fetch has ended. No fake time passes: the cover
 * attempt takes none, so the validation's cover wait ends with it and the answer is the stored one, cover or not
 * (a validation that waited on past the cover's end would never answer).
 */
async function validateThenSettle(k: ServiceKit) {
	const asked = Date.now();
	const answered = await k.service.resolveForValidation(ALICE, HADES_APP_ID);
	expect(Date.now()).toBe(asked);
	await k.service.whenIdle();
	const stored = await k.service.lookupStored(HADES_APP_ID);
	expect(answered).toEqual(stored);
	return stored;
}

/** `value` after `ms` of fake time. */
function later<T>(ms: number, value: T): Promise<T> {
	return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

/** One turn of the real event loop (not faked): sharp, the mocks and promise chains run while fake time stands. */
function realTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/** Turns the real event loop until `done` holds, then a few more so every chain started meanwhile has run. */
async function until(done: () => boolean): Promise<void> {
	const giveUp = performance.now() + 10_000;
	while (!done()) {
		if (performance.now() > giveUp) throw new Error('condition never held');
		await realTurn();
	}
	for (let i = 0; i < 20; i++) await realTurn();
}

/** A validation's answer and when (in fake ms since `START`) it came. */
function track<T>(promise: Promise<T>): {done: boolean; at: number; value: T | undefined} {
	const tracked = {done: false, at: -1, value: undefined as T | undefined};
	void promise.then((value) => {
		tracked.done = true;
		tracked.at = Date.now() - START;
		tracked.value = value;
	});
	return tracked;
}

async function kit(): Promise<ServiceKit> {
	return createServiceKit({logger});
}

/** Makes the kit's media fake answer `answer` for cover requests, and the default icon for the rest. */
async function coverAnswers(k: ServiceKit, answer: Parameters<FakeSteamMedia['answerWith']>[0]): Promise<void> {
	const icon = await metadataFor(await testImage(32, 32, 'jpeg'));
	k.media.answerWith((url) => (isCoverUrl(url) ? answer(url) : icon));
}

async function webpDimensions(
	k: ServiceKit,
	hash: string,
): Promise<{format?: string; width?: number; height?: number}> {
	const body = await k.storage.readObject(Config.s3.buckets.cdn, gameIconStorageKey(hash));
	const {format, width, height} = await sharp(Buffer.from(body)).metadata();
	return {format, width, height};
}

describe('cover fetcher', () => {
	function setup(): {media: FakeSteamMedia; fetcher: SteamIconFetcher; reported: Array<SteamRequestKind>} {
		const unfurler = new FakeSteamUnfurler();
		const media = new FakeSteamMedia();
		const reported: Array<SteamRequestKind> = [];
		return {media, reported, fetcher: new SteamIconFetcher(unfurler, media, {onRequest: (k) => reported.push(k)})};
	}

	it('lookup_reads_library_capsule_from_the_recorded_answers', async () => {
		const {fetcher} = setup();
		const unfurler = new FakeSteamUnfurler(() => jsonAnswer(loadSteamFixture('steam_getitems_730.json')));
		const cs2 = new SteamIconFetcher(unfurler, new FakeSteamMedia());
		// 730's other assets sit under hash directories; its library_capsule does not.
		expect(await cs2.lookup(CS2_APP_ID)).toEqual({
			kind: 'icon',
			communityIcon: '8dbc71957312bbd3baea65848b545be9eae2a355',
			libraryCapsule: 'library_600x900.jpg',
		});
		expect(fetcher).toBeDefined();
	});

	it('steams_newer_library_capsule_file_name_is_a_cover_too', async () => {
		// Cyberpunk 2077 (1091500), 2026-11-28: Steam names the same 300x450 picture `library_capsule.jpg`.
		for (const capsule of ['library_capsule.jpg', '6399de67cce3cecadce7900e03f6e09ff910a235/library_capsule.jpg']) {
			const unfurler = new FakeSteamUnfurler((request) => steamAnswersIconFor(request, withLibraryCapsule(capsule)));
			const fetcher = new SteamIconFetcher(unfurler, new FakeSteamMedia());
			expect(await fetcher.lookup(HADES_APP_ID), capsule).toMatchObject({kind: 'icon', libraryCapsule: capsule});
		}
	});

	it('a_missing_or_malformed_library_capsule_is_no_cover_and_the_icon_stands', async () => {
		for (const capsule of [
			undefined,
			null,
			'',
			42,
			'library_600x900_2x.jpg',
			'library_capsule_2x.jpg',
			'library_capsule.png',
			'../library_capsule.jpg',
			'../../../evil/library_600x900.jpg',
			'https://evil.example/library_600x900.jpg',
			`${'A'.repeat(40)}/library_600x900.jpg`,
			'library_600x900.jpg?x=1',
		]) {
			const unfurler = new FakeSteamUnfurler((request) => steamAnswersIconFor(request, withLibraryCapsule(capsule)));
			const fetcher = new SteamIconFetcher(unfurler, new FakeSteamMedia());
			expect(await fetcher.lookup(HADES_APP_ID), String(capsule)).toMatchObject({kind: 'icon', libraryCapsule: null});
		}
		const unfurler = new FakeSteamUnfurler((request) =>
			steamAnswersIconFor(request, withLibraryCapsule(HASHED_CAPSULE)),
		);
		expect(await new SteamIconFetcher(unfurler, new FakeSteamMedia()).lookup(HADES_APP_ID)).toMatchObject({
			kind: 'icon',
			libraryCapsule: HASHED_CAPSULE,
		});
	});

	it('cover_url_is_the_fixed_host_and_path', () => {
		expect(buildCoverUrl(HADES_APP_ID, HADES_LIBRARY_CAPSULE).href).toBe(
			`https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1145360/library_600x900.jpg`,
		);
		expect(buildCoverUrl(730, HASHED_CAPSULE).href).toBe(
			`https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/730/${HASHED_CAPSULE}`,
		);
		expect([...STEAM_COVER_HOSTS]).toEqual([STEAM_IMAGE_HOST]);
		expect(STEAM_ALLOWED_HOSTS).toContain(STEAM_IMAGE_HOST);
		for (const bad of ['library_600x900.png', '../library_600x900.jpg', 'x/library_600x900.jpg']) {
			expect(() => buildCoverUrl(HADES_APP_ID, bad)).toThrow(GameIconUrlRefused);
		}
		expect(() => buildCoverUrl(0, HADES_LIBRARY_CAPSULE)).toThrow(GameIconUrlRefused);
	});

	it('fetch_cover_asks_the_proxy_once_without_redirects_and_accepts_the_recorded_capsules', async () => {
		for (const name of ['steam_library_capsule_1145360.jpg', 'steam_library_capsule_730.jpg'] as const) {
			const {media, fetcher, reported} = setup();
			const recorded = await metadataFor(loadSteamPicture(name));
			media.answerWith(() => recorded);
			const cover = await fetcher.fetchCover(HADES_APP_ID, HADES_LIBRARY_CAPSULE);
			expect(cover, name).toMatchObject({kind: 'ok', width: 300, height: 450});
			expect(reported).toEqual(['cover']);
			expect(media.externalRequests).toEqual([
				{
					type: 'external',
					url: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1145360/library_600x900.jpg',
					with_base64: true,
					nsfw: 'block',
					follow_redirects: false,
				},
			]);
			expect(media.externalOptions[0]).toMatchObject({sizeBytes: GAME_COVER_SOURCE_MAX_BYTES});
		}
	});

	it('a_600x900_jpeg_is_accepted', async () => {
		const {media, fetcher} = setup();
		const big = await metadataFor(await testImage(600, 900, 'jpeg'));
		media.answerWith(() => big);
		expect(await fetcher.fetchCover(HADES_APP_ID, HADES_LIBRARY_CAPSULE)).toMatchObject({
			kind: 'ok',
			width: 600,
			height: 900,
		});
	});

	it('wrong_dimensions_format_size_and_nsfw_are_refused', async () => {
		const cases: Array<[string, () => Promise<Awaited<ReturnType<typeof metadataFor>> | null>, string]> = [
			['600x899', async () => metadataFor(await testImage(600, 899, 'jpeg')), 'dimensions'],
			['600x600', async () => metadataFor(await testImage(600, 600, 'jpeg')), 'dimensions'],
			['900x600', async () => metadataFor(await testImage(900, 600, 'jpeg')), 'dimensions'],
			['32x32', async () => metadataFor(await testImage(32, 32, 'jpeg')), 'dimensions'],
			['png 300x450', async () => metadataFor(await testImage(300, 450, 'png')), 'format'],
			['webp 300x450', async () => metadataFor(await testImage(300, 450, 'webp')), 'format'],
			[
				'jpeg bytes said to be png',
				async () => metadataFor(steamCoverBytes(), {format: 'png', content_type: 'image/png'}),
				'format',
			],
			[
				'oversized said',
				async () => metadataFor(steamCoverBytes(), {size: GAME_COVER_SOURCE_MAX_BYTES + 1}),
				'too_large',
			],
			[
				'oversized bytes',
				async () => {
					const padded = Buffer.concat([steamCoverBytes(), Buffer.alloc(GAME_COVER_SOURCE_MAX_BYTES)]);
					return metadataFor(steamCoverBytes(), {base64: padded.toString('base64')});
				},
				'too_large',
			],
			['nsfw flag', async () => metadataFor(steamCoverBytes(), {nsfw: true}), 'nsfw'],
			['no bytes', async () => metadataFor(steamCoverBytes(), {base64: undefined}), 'format'],
			['proxy could not fetch (redirect, 404, timeout)', async () => null, 'transport'],
		];
		for (const [name, answer, reason] of cases) {
			const {media, fetcher} = setup();
			const meta = await answer();
			media.answerWith(() => meta);
			expect(await fetcher.fetchCover(HADES_APP_ID, HADES_LIBRARY_CAPSULE), name).toEqual({kind: 'failed', reason});
		}
		const {media, fetcher} = setup();
		media.answerWith(() => {
			throw new ExplicitContentCannotBeSentError(0.99);
		});
		expect(await fetcher.fetchCover(HADES_APP_ID, HADES_LIBRARY_CAPSULE)).toEqual({kind: 'failed', reason: 'nsfw'});
	});

	it('a_rotated_jpeg_is_refused', async () => {
		const {media, fetcher} = setup();
		const rotated = await sharp(steamCoverBytes()).withMetadata({orientation: 6}).jpeg().toBuffer();
		const meta = await metadataFor(rotated);
		media.answerWith(() => meta);
		expect(await fetcher.fetchCover(HADES_APP_ID, HADES_LIBRARY_CAPSULE)).toEqual({kind: 'failed', reason: 'format'});
	});
});

describe('encodeGameCover', () => {
	it('crops_the_top_square_and_scales_to_128_webp', async () => {
		// Top 300x300 red, bottom 300x150 blue: only red may survive the crop.
		const top = Buffer.alloc(300 * 300 * 3);
		for (let i = 0; i < top.length; i += 3) top[i] = 255;
		const bottom = Buffer.alloc(300 * 150 * 3);
		for (let i = 2; i < bottom.length; i += 3) bottom[i] = 255;
		const source = await sharp(Buffer.concat([top, bottom]), {raw: {width: 300, height: 450, channels: 3}})
			.jpeg({quality: 95})
			.toBuffer();
		const {webp, hash, edge} = await encodeGameCover(source);
		expect(edge).toBe(GAME_COVER_STORED_EDGE);
		expect(await sharp(webp).metadata()).toMatchObject({format: 'webp', width: 128, height: 128});
		const {data} = await sharp(webp).removeAlpha().raw().toBuffer({resolveWithObject: true});
		// The bottom rows are red too: the blue part was cut away.
		for (const row of [0, 64, 127]) {
			const i = (row * 128 + 64) * 3;
			expect(data[i]!, `row ${row}`).toBeGreaterThan(200);
			expect(data[i + 2]!, `row ${row}`).toBeLessThan(60);
		}
		expect(hash).toMatch(/^[0-9a-f]{16}$/);
		const {createHash} = await import('node:crypto');
		expect(hash).toBe(createHash('sha256').update(webp).digest('hex').slice(0, 16));
	});

	it('the_recorded_capsules_encode_to_128_and_600x900_too', async () => {
		for (const bytes of [
			loadSteamPicture('steam_library_capsule_1145360.jpg'),
			loadSteamPicture('steam_library_capsule_730.jpg'),
			await testImage(600, 900, 'jpeg'),
		]) {
			const {webp} = await encodeGameCover(bytes);
			expect(await sharp(webp).metadata()).toMatchObject({format: 'webp', width: 128, height: 128});
			const meta = await sharp(webp).metadata();
			expect(meta.exif).toBeUndefined();
			expect(meta.icc).toBeUndefined();
		}
	});
});

describe('GameIconService covers', () => {
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
		vi.setSystemTime(START);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('cover_present_is_stored_answered_and_kept_on_the_row', async () => {
		const k = await kit();
		const cover = await expectedCoverHash();
		const ref = await validateThenSettle(k);
		expect(ref).toMatchObject({source: 'steam', cover});
		expect(await k.service.lookupStored(HADES_APP_ID)).toEqual(ref);
		expect(coverRequests(k).map((request) => request.url)).toEqual([
			'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1145360/library_600x900.jpg',
		]);
		expect(await webpDimensions(k, cover)).toEqual({format: 'webp', width: 128, height: 128});
		expect(await k.repository.get('steam', HADES)).toMatchObject({
			state: 'ok',
			cover_hash: cover,
			steam_cover: HADES_LIBRARY_CAPSULE,
			next_check_at: new Date(START + GAME_ICON_OK_RECHECK_MS),
		});
		// One lookup, one icon request, one cover request.
		expect(k.steamRequests()).toBe(3);
	});

	it('a_cover_written_100_ms_after_the_icon_is_in_the_first_answer', async () => {
		const k = await kit();
		const cover = await metadataFor(steamCoverBytes());
		await coverAnswers(k, () => later(100, cover));
		const answer = track(k.service.resolveForValidation(ALICE, HADES_APP_ID));
		await until(() => coverRequests(k).length === 1);
		// The icon row is written; the validation waits for the cover.
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'ok', cover_hash: null});
		expect(answer.done).toBe(false);
		await vi.advanceTimersByTimeAsync(100);
		await until(() => answer.done);
		expect(answer.at).toBe(100);
		expect(answer.value).toEqual({
			source: 'steam',
			hash: expect.stringMatching(/^[0-9a-f]{16}$/),
			cover: await expectedCoverHash(),
		});
		await k.service.whenIdle();
		expect(await k.service.lookupStored(HADES_APP_ID)).toEqual(answer.value);
	});

	it('a_cover_later_than_the_wait_answers_the_icon_at_the_waits_end_and_lands_on_the_row_later', async () => {
		const k = await kit();
		const cover = await metadataFor(steamCoverBytes());
		// After the wait, inside the 1.5 s budget.
		expect(900).toBeGreaterThan(GAME_COVER_VALIDATION_WAIT_MS);
		expect(900).toBeLessThan(GAME_ICON_VALIDATION_BUDGET_MS);
		await coverAnswers(k, () => later(900, cover));
		const answer = track(k.service.resolveForValidation(ALICE, HADES_APP_ID));
		await until(() => coverRequests(k).length === 1);
		expect(answer.done).toBe(false);
		await vi.advanceTimersByTimeAsync(GAME_COVER_VALIDATION_WAIT_MS);
		await until(() => answer.done);
		expect(answer.at).toBe(GAME_COVER_VALIDATION_WAIT_MS);
		expect(answer.value).toMatchObject({source: 'steam', hash: expect.stringMatching(/^[0-9a-f]{16}$/)});
		expect(answer.value).not.toHaveProperty('cover');
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'ok', cover_hash: null});
		await vi.advanceTimersByTimeAsync(900 - GAME_COVER_VALIDATION_WAIT_MS);
		await k.service.whenIdle();
		expect(await k.repository.get('steam', HADES)).toMatchObject({
			cover_hash: await expectedCoverHash(),
			steam_cover: HADES_LIBRARY_CAPSULE,
		});
		expect(await k.service.lookupStored(HADES_APP_ID)).toMatchObject({cover: await expectedCoverHash()});
	});

	it('an_icon_at_1200_ms_still_gets_a_cover_written_100_ms_later', async () => {
		const k = await kit();
		k.unfurler.answerWith((request) => later(1_200, steamAnswersIconFor(request)));
		const cover = await metadataFor(steamCoverBytes());
		await coverAnswers(k, () => later(100, cover));
		const answer = track(k.service.resolveForValidation(ALICE, HADES_APP_ID));
		await until(() => k.unfurler.requests.length === 1);
		await vi.advanceTimersByTimeAsync(1_200);
		await until(() => coverRequests(k).length === 1);
		expect(answer.done).toBe(false);
		await vi.advanceTimersByTimeAsync(100);
		await until(() => answer.done);
		expect(answer.at).toBe(1_300);
		expect(answer.value).toMatchObject({cover: await expectedCoverHash()});
	});

	it('an_icon_at_1450_ms_is_answered_at_once_with_no_wait_past_the_budget', async () => {
		const k = await kit();
		k.unfurler.answerWith((request) => later(1_450, steamAnswersIconFor(request)));
		const cover = await metadataFor(steamCoverBytes());
		// The cover would come inside the budget, but too close to its end to be waited for.
		expect(1_450 + 30).toBeLessThan(GAME_ICON_VALIDATION_BUDGET_MS);
		await coverAnswers(k, () => later(30, cover));
		const answer = track(k.service.resolveForValidation(ALICE, HADES_APP_ID));
		await until(() => k.unfurler.requests.length === 1);
		await vi.advanceTimersByTimeAsync(1_450);
		await until(() => answer.done);
		expect(answer.at).toBe(1_450);
		expect(answer.value).toMatchObject({source: 'steam', hash: expect.stringMatching(/^[0-9a-f]{16}$/)});
		expect(answer.value).not.toHaveProperty('cover');
		await vi.advanceTimersByTimeAsync(30);
		await k.service.whenIdle();
		expect(await k.service.lookupStored(HADES_APP_ID)).toMatchObject({cover: await expectedCoverHash()});
	});

	it('a_cover_that_hangs_to_its_timeout_costs_the_icon_at_most_the_wait', async () => {
		const k = await kit();
		// What the media service answers once its 5 s timeout fires: nothing.
		await coverAnswers(k, () => later(STEAM_IMAGE_REQUEST_TIMEOUT_MS, null));
		const answer = track(k.service.resolveForValidation(ALICE, HADES_APP_ID));
		await until(() => coverRequests(k).length === 1);
		// A second player meanwhile gets the icon from the row at once.
		expect(await k.service.lookupStored(HADES_APP_ID)).toMatchObject({source: 'steam'});
		expect(answer.done).toBe(false);
		await vi.advanceTimersByTimeAsync(GAME_COVER_VALIDATION_WAIT_MS);
		await until(() => answer.done);
		expect(answer.at).toBe(GAME_COVER_VALIDATION_WAIT_MS);
		expect(answer.value).toMatchObject({source: 'steam', hash: expect.stringMatching(/^[0-9a-f]{16}$/)});
		expect(answer.value).not.toHaveProperty('cover');
		// The lease is held for the cover fetch as before the wait existed, and no longer.
		expect(await k.kv.acquireLock(LOCK, 'other', 30)).toBe(false);
		await vi.advanceTimersByTimeAsync(STEAM_IMAGE_REQUEST_TIMEOUT_MS - GAME_COVER_VALIDATION_WAIT_MS);
		await k.service.whenIdle();
		expect(await k.kv.acquireLock(LOCK, 'other', 30)).toBe(true);
		const row = await k.repository.get('steam', HADES);
		expect(row).toMatchObject({state: 'ok', cover_hash: null, steam_cover: null});
		expect(row?.next_check_at?.getTime()).toBeLessThanOrEqual(Date.now() + GAME_ICON_FAILED_MAX_MS);
	});

	it('a_refused_or_failed_cover_ends_the_wait_with_the_icon_at_once', async () => {
		for (const meta of [await metadataFor(await testImage(600, 600, 'jpeg')), null]) {
			vi.setSystemTime(START);
			const k = await kit();
			await k.repository.delete('steam', HADES);
			// Refused (wrong dimensions) or failed (the proxy's nothing), 100 ms after it was asked for.
			await coverAnswers(k, () => later(100, meta));
			const answer = track(k.service.resolveForValidation(ALICE, HADES_APP_ID));
			await until(() => coverRequests(k).length === 1);
			expect(answer.done).toBe(false);
			await vi.advanceTimersByTimeAsync(100);
			await until(() => answer.done);
			// Answered when the cover attempt ended, not at the end of the wait.
			expect(answer.at).toBe(100);
			expect(answer.value).toMatchObject({source: 'steam', hash: expect.stringMatching(/^[0-9a-f]{16}$/)});
			expect(answer.value).not.toHaveProperty('cover');
			await k.service.whenIdle();
		}
	});

	it('a_lock_lost_or_a_block_during_the_wait_still_answers_the_icon', async () => {
		const k = await kit();
		const cover = await metadataFor(steamCoverBytes());
		await coverAnswers(k, () => later(100, cover));
		const answer = track(k.service.resolveForValidation(ALICE, HADES_APP_ID));
		await until(() => coverRequests(k).length === 1);
		const written = await k.repository.get('steam', HADES);
		expect(written).toMatchObject({state: 'ok'});
		// The lock expired (say the process stalled); its new holder blocks the game.
		await k.kv.del(LOCK);
		expect(await k.kv.acquireLock(LOCK, 'other', 30)).toBe(true);
		await k.repository.upsert({...written!, state: 'blocked', hash: null, cover_hash: null});
		await vi.advanceTimersByTimeAsync(100);
		await until(() => answer.done);
		expect(answer.at).toBe(100);
		// The icon this validation wrote, as before the wait existed; the cover is discarded.
		expect(answer.value).toEqual({source: 'steam', hash: written!.hash});
		await k.service.whenIdle();
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'blocked', cover_hash: null});
		expect(await k.kv.get(LOCK)).toBe('other');
	});

	it('a_missing_cover_blob_is_never_named_while_it_is_fetched_again', async () => {
		const k = await kit();
		const GONE = '00000000deadbeef';
		await k.repository.upsert(
			iconRow(HADES, {
				next_check_at: new Date(START - MINUTE_MS),
				cover_hash: GONE,
				steam_cover: HADES_LIBRARY_CAPSULE,
			}),
		);
		await k.storage.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: gameIconStorageKey('3f9c0a7d12e4b8a6'),
			body: new Uint8Array([1]),
		});
		// The cover blob is gone, and fetching it again fails for a passing reason.
		await coverAnswers(k, () => null);
		const row = await k.service.refresh(HADES_APP_ID);
		expect(row).toMatchObject({cover_hash: null, steam_cover: null});
		expect(await k.service.lookupStored(HADES_APP_ID)).toEqual({source: 'steam', hash: '3f9c0a7d12e4b8a6'});
		expect(row?.next_check_at?.getTime()).toBe(Date.now() + GAME_ICON_FAILED_MAX_MS);
	});

	it('no_library_capsule_is_ok_without_cover_and_no_cover_request', async () => {
		const k = await kit();
		k.unfurler.answerWith((request) => steamAnswersIconFor(request, withLibraryCapsule(undefined)));
		const ref = await validateThenSettle(k);
		expect(ref).not.toBeNull();
		expect(ref).not.toHaveProperty('cover');
		expect(coverRequests(k)).toHaveLength(0);
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'ok', cover_hash: null, steam_cover: null});
	});

	it('malformed_library_capsule_is_ok_without_cover_and_never_requested', async () => {
		const k = await kit();
		k.unfurler.answerWith((request) =>
			steamAnswersIconFor(request, withLibraryCapsule('https://evil.example/library_600x900.jpg')),
		);
		const ref = await validateThenSettle(k);
		expect(ref).not.toBeNull();
		expect(ref).not.toHaveProperty('cover');
		expect(coverRequests(k)).toHaveLength(0);
		expect(allRequestedSteamUrls.some((url) => url.includes('evil'))).toBe(false);
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'ok', cover_hash: null});
	});

	it('wrong_dimensions_or_oversized_cover_is_final_for_that_name_and_the_icon_stands', async () => {
		for (const meta of [
			await metadataFor(await testImage(600, 600, 'jpeg')),
			await metadataFor(steamCoverBytes(), {size: GAME_COVER_SOURCE_MAX_BYTES + 1}),
		]) {
			vi.setSystemTime(START);
			const k = await kit();
			await k.repository.delete('steam', HADES);
			await coverAnswers(k, () => meta);
			const ref = await validateThenSettle(k);
			expect(ref).not.toBeNull();
			expect(ref).not.toHaveProperty('cover');
			const row = await k.repository.get('steam', HADES);
			// Refused for this name: remembered, and not asked again at the next refresh.
			expect(row).toMatchObject({state: 'ok', cover_hash: null, steam_cover: HADES_LIBRARY_CAPSULE});
			expect(row?.next_check_at).toEqual(new Date(START + GAME_ICON_OK_RECHECK_MS));
			vi.setSystemTime(START + GAME_ICON_OK_RECHECK_MS + 1);
			const before = coverRequests(k).length;
			await k.storage.uploadObject({
				bucket: Config.s3.buckets.cdn,
				key: gameIconStorageKey(row!.hash!),
				body: new Uint8Array([1]),
			});
			expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({state: 'ok', cover_hash: null});
			expect(coverRequests(k)).toHaveLength(before);
		}
	});

	it('redirect_or_transport_failure_keeps_the_icon_and_asks_again_within_a_day', async () => {
		const k = await kit();
		// What the proxy answers for a refused redirect (`follow_redirects: false`): no metadata at all.
		await coverAnswers(k, () => null);
		const ref = await validateThenSettle(k);
		expect(ref).not.toBeNull();
		expect(ref).not.toHaveProperty('cover');
		expect(coverRequests(k)[0]).toMatchObject({follow_redirects: false});
		const row = await k.repository.get('steam', HADES);
		expect(row).toMatchObject({state: 'ok', cover_hash: null, steam_cover: null, failures: 0});
		expect(row?.next_check_at).toEqual(new Date(START + GAME_ICON_FAILED_MAX_MS));
		// The next refresh finds Steam well again: the cover arrives, the icon is not fetched again.
		vi.setSystemTime(START + GAME_ICON_FAILED_MAX_MS);
		const cover = await metadataFor(steamCoverBytes());
		await coverAnswers(k, () => cover);
		const icons = iconRequests(k).length;
		expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({cover_hash: await expectedCoverHash()});
		expect(iconRequests(k)).toHaveLength(icons);
	});

	it('budget_exhausted_between_icon_and_cover_keeps_the_icon', async () => {
		const k = await kit();
		// A first fetch may use 20 of the minute's 30: leave exactly the lookup and the two icon requests.
		const firstFetchShare = Math.floor((GAME_ICON_STEAM_REQUESTS_PER_MINUTE * 2) / 3);
		for (let i = 0; i < firstFetchShare - 3; i++) expect(await k.budget.takeSteamRequest('first_fetch')).toBe(true);
		const ref = await validateThenSettle(k);
		expect(ref).toMatchObject({source: 'steam'});
		expect(ref).not.toHaveProperty('cover');
		expect(coverRequests(k)).toHaveLength(0);
		const row = await k.repository.get('steam', HADES);
		expect(row).toMatchObject({state: 'ok', cover_hash: null, failures: 0});
		// Retried like any empty budget, not in 30 days.
		expect(row?.next_check_at).toEqual(new Date(START + GAME_ICON_BUDGET_EMPTY_RETRY_MS));
		vi.setSystemTime(START + GAME_ICON_BUDGET_EMPTY_RETRY_MS);
		const icons = iconRequests(k).length;
		expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({cover_hash: await expectedCoverHash()});
		expect(iconRequests(k)).toHaveLength(icons);
	});

	it('pre_existing_row_gains_a_cover_at_its_next_refresh_without_an_icon_request', async () => {
		const k = await kit();
		// A row stored before covers: no cover columns at all, as the old API wrote it.
		const {cover_hash, steam_cover, retired_cover_hash, retired_cover_at, ...old} = iconRow(HADES, {
			next_check_at: new Date(START - MINUTE_MS),
		});
		void [cover_hash, steam_cover, retired_cover_hash, retired_cover_at];
		await k.repository.upsert(old as never);
		await k.storage.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: gameIconStorageKey(old.hash!),
			body: new Uint8Array([1]),
		});
		// Before its refresh it answers the icon alone.
		expect(await k.service.lookupStored(HADES_APP_ID)).toEqual({source: 'steam', hash: old.hash});
		const row = await k.service.refresh(HADES_APP_ID);
		expect(row).toMatchObject({hash: old.hash, cover_hash: await expectedCoverHash()});
		expect(iconRequests(k)).toHaveLength(0);
		expect(coverRequests(k)).toHaveLength(1);
		expect(k.unfurler.requests).toHaveLength(1);
		expect(await k.service.lookupStored(HADES_APP_ID)).toEqual({
			source: 'steam',
			hash: old.hash,
			cover: await expectedCoverHash(),
		});
	});

	it('cover_change_retires_the_old_blob_which_is_deleted_only_when_unused', async () => {
		const k = await kit();
		const OLD = '00000000c0ffee00';
		const SHARED_ELSEWHERE = '00000000c0ffee11';
		await k.repository.upsert(
			iconRow(HADES, {next_check_at: new Date(START - MINUTE_MS), cover_hash: OLD, steam_cover: HADES_LIBRARY_CAPSULE}),
		);
		// Another app's row serves the old cover as its own cover.
		await k.repository.upsert(iconRow(70n, {hash: 'ffffffffffffffff', cover_hash: OLD}));
		for (const hash of ['3f9c0a7d12e4b8a6', OLD]) {
			await k.storage.uploadObject({
				bucket: Config.s3.buckets.cdn,
				key: gameIconStorageKey(hash),
				body: new Uint8Array([1]),
			});
		}
		k.unfurler.answerWith((request) => steamAnswersIconFor(request, withLibraryCapsule(HASHED_CAPSULE)));
		const row = await k.service.refresh(HADES_APP_ID);
		const cover = await expectedCoverHash();
		expect(row).toMatchObject({cover_hash: cover, steam_cover: HASHED_CAPSULE, retired_cover_hash: OLD});
		expect(row?.retired_cover_at).toEqual(new Date(START));
		// Nothing is deleted at once: viewers still hold activities naming the old cover.
		expect(k.deletions.queued).toEqual([]);
		vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS - 1);
		await k.service.sweep();
		expect(k.deletions.queued).toEqual([]);
		vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS);
		await k.service.sweep();
		// The retired slot is cleared, but the blob is still another row's cover: not queued.
		expect(await k.repository.get('steam', HADES)).toMatchObject({retired_cover_hash: null, retired_cover_at: null});
		expect(k.deletions.queued).toEqual([]);

		// Same again with nobody else using it: queued once 7 days have passed.
		await k.repository.delete('steam', 70n);
		await k.repository.upsert({
			...(await k.repository.get('steam', HADES))!,
			retired_cover_hash: SHARED_ELSEWHERE,
			retired_cover_at: new Date(Date.now() - GAME_ICON_RETIRED_KEEP_MS),
		});
		await k.service.sweep();
		expect(k.deletions.queued.map((item) => item.s3Key)).toEqual([gameIconStorageKey(SHARED_ELSEWHERE)]);
	});

	it('a_cover_that_disappears_from_steam_is_retired_not_deleted', async () => {
		const k = await kit();
		const OLD = '00000000c0ffee00';
		await k.repository.upsert(
			iconRow(HADES, {next_check_at: new Date(START - MINUTE_MS), cover_hash: OLD, steam_cover: HADES_LIBRARY_CAPSULE}),
		);
		await k.storage.uploadObject({
			bucket: Config.s3.buckets.cdn,
			key: gameIconStorageKey('3f9c0a7d12e4b8a6'),
			body: new Uint8Array([1]),
		});
		k.unfurler.answerWith((request) => steamAnswersIconFor(request, withLibraryCapsule(undefined)));
		expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({
			cover_hash: null,
			steam_cover: null,
			retired_cover_hash: OLD,
		});
		expect(await k.service.lookupStored(HADES_APP_ID)).toEqual({source: 'steam', hash: '3f9c0a7d12e4b8a6'});
		expect(k.deletions.queued).toEqual([]);
	});

	it('the_deletion_queue_check_keeps_a_blob_a_row_uses_as_cover', async () => {
		const {createGameIconStorageKeyCheck} = await import('@app/api/game_icons/GameIconBlobs');
		const k = await kit();
		await k.repository.upsert(iconRow(HADES, {cover_hash: '00000000c0ffee00'}));
		await k.repository.upsert(
			iconRow(70n, {retired_cover_hash: '00000000c0ffee22', retired_cover_at: new Date(START - MINUTE_MS)}),
		);
		const check = createGameIconStorageKeyCheck(k.repository);
		expect(await check('game-icons/steam/00000000c0ffee00')).toBe(true);
		expect(await check('game-icons/steam/00000000c0ffee22')).toBe(true);
		expect(await check('game-icons/steam/00000000c0ffee33')).toBe(false);
	});

	it('block_withholds_icon_and_cover_and_unblock_restores_both', async () => {
		const k = await kit();
		const cover = await expectedCoverHash();
		const ref = await validateThenSettle(k);
		expect(ref).toMatchObject({cover});
		const {row, previousCoverHash} = await k.service.block(HADES_APP_ID);
		expect(previousCoverHash).toBe(cover);
		expect(row).toMatchObject({state: 'blocked', hash: null, cover_hash: null});
		expect(k.deletions.queued.map((item) => item.s3Key)).toEqual([
			gameIconStorageKey(ref!.hash),
			gameIconStorageKey(cover),
		]);
		expect(await k.service.lookupStored(HADES_APP_ID)).toBeNull();
		// The deletion queue's own check, run after the block, lets both go.
		const {createGameIconStorageKeyCheck} = await import('@app/api/game_icons/GameIconBlobs');
		const check = createGameIconStorageKeyCheck(k.repository);
		expect(await check(gameIconStorageKey(cover))).toBe(false);
		expect(await check(gameIconStorageKey(ref!.hash))).toBe(false);
		// Never re-fetched while blocked.
		const requests = k.steamRequests();
		vi.setSystemTime(START + 2 * GAME_ICON_OK_RECHECK_MS);
		await k.service.refresh(HADES_APP_ID);
		expect(k.steamRequests()).toBe(requests);

		expect(await k.service.unblock(HADES_APP_ID)).toBe(true);
		expect(await validateThenSettle(k)).toEqual({...ref});
	});

	it('the_sweep_clears_a_cover_an_older_api_left_on_a_blocked_row', async () => {
		const k = await kit();
		// An API without covers blocks: it writes hash null and leaves the merged cover column alone.
		await k.repository.upsert(iconRow(HADES, {state: 'blocked', hash: null, cover_hash: '00000000c0ffee00'}));
		expect(await k.service.lookupStored(HADES_APP_ID)).toBeNull();
		await k.service.sweep();
		expect(await k.repository.get('steam', HADES)).toMatchObject({state: 'blocked', cover_hash: null});
		expect(k.deletions.queued.map((item) => item.s3Key)).toEqual([gameIconStorageKey('00000000c0ffee00')]);
	});

	it('unblocking_a_row_an_older_api_blocked_lets_its_cover_be_collected', async () => {
		const k = await kit();
		const LEFT = '00000000c0ffee77';
		await k.repository.upsert(iconRow(HADES, {state: 'blocked', hash: null, cover_hash: LEFT, next_check_at: null}));
		expect(await k.service.unblock(HADES_APP_ID)).toBe(true);
		expect(await k.repository.get('steam', HADES)).toBeNull();
		vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS - 1);
		await k.service.sweep();
		expect(k.deletions.queued).toEqual([]);
		vi.setSystemTime(START + GAME_ICON_RETIRED_KEEP_MS);
		await k.service.sweep();
		expect(k.deletions.queued.map((item) => item.s3Key)).toEqual([gameIconStorageKey(LEFT)]);
	});

	it('an_icon_change_with_an_unchanged_cover_fetches_no_cover', async () => {
		const k = await kit();
		const cover = await expectedCoverHash();
		await validateThenSettle(k);
		vi.setSystemTime(START + GAME_ICON_OK_RECHECK_MS);
		k.unfurler.answerWith((request) => steamAnswersIconFor(request, withCommunityIcon('b'.repeat(40))));
		const covers = coverRequests(k).length;
		expect(await k.service.refresh(HADES_APP_ID)).toMatchObject({steam_icon: 'b'.repeat(40), cover_hash: cover});
		expect(coverRequests(k)).toHaveLength(covers);
	});

	afterAll(() => {
		for (const entry of logger.entries) {
			const text = serialiseLogEntry(entry);
			expect(text.includes(String(ALICE)) && text.includes(String(HADES_APP_ID)), text).toBe(false);
		}
	});
});
