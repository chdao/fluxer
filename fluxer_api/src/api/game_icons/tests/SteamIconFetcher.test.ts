// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	assertAllowedSteamUrl,
	buildImageUrls,
	buildLookupUrl,
	GameIconUrlRefused,
	STEAM_IMAGE_HOSTS,
	STEAM_IMAGE_REQUEST_TIMEOUT_MS,
	STEAM_LOOKUP_HOSTS,
	SteamIconFetcher,
	type SteamRequestKind,
} from '@app/api/game_icons/SteamIconFetcher';
import {
	allRequestedSteamUrls,
	animatedImage,
	FakeSteamMedia,
	FakeSteamUnfurler,
	HADES_APP_ID,
	HADES_COMMUNITY_ICON,
	handMadeApng,
	jsonAnswer,
	loadSteamFixture,
	loadSteamFixtureText,
	metadataFor,
	type SteamGetItemsAnswer,
	testImage,
} from '@app/api/game_icons/tests/FakeSteam';
import {STEAM_ALLOWED_HOSTS, STEAM_APP_ID_MAX, STEAM_LOOKUP_MAX_BYTES} from '@fluxer/constants/src/GameIconConstants';
import {BadGatewayError} from '@fluxer/errors/src/domains/core/BadGatewayError';
import {GatewayTimeoutError} from '@fluxer/errors/src/domains/core/GatewayTimeoutError';
import {ExplicitContentCannotBeSentError} from '@fluxer/errors/src/domains/moderation/ExplicitContentCannotBeSentError';
import {afterAll, afterEach, describe, expect, it} from 'vitest';

const PRIMARY = `https://shared.fastly.steamstatic.com/community_assets/images/apps/${HADES_APP_ID}/${HADES_COMMUNITY_ICON}.jpg`;
const FALLBACK = `https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/${HADES_APP_ID}/${HADES_COMMUNITY_ICON}.jpg`;

function hades(): SteamGetItemsAnswer {
	return loadSteamFixture('steam_getitems_1145360.json');
}

function hadesItem(answer: SteamGetItemsAnswer): Record<string, unknown> {
	return answer.response.store_items[0]!;
}

function setup(): {
	unfurler: FakeSteamUnfurler;
	media: FakeSteamMedia;
	fetcher: SteamIconFetcher;
	reported: Array<SteamRequestKind>;
} {
	const unfurler = new FakeSteamUnfurler();
	const media = new FakeSteamMedia();
	const reported: Array<SteamRequestKind> = [];
	return {
		unfurler,
		media,
		reported,
		fetcher: new SteamIconFetcher(unfurler, media, {onRequest: (kind) => reported.push(kind)}),
	};
}

// Every URL a fake was asked for during one test is checked after it, whatever order the tests run in.
let checkedUrlCount = 0;

afterEach(() => {
	for (const url of allRequestedSteamUrls) {
		expect(() => assertAllowedSteamUrl(new URL(url)), url).not.toThrow();
		expect(url).not.toContain('evil');
	}
	checkedUrlCount += allRequestedSteamUrls.length;
	allRequestedSteamUrls.length = 0;
});

afterAll(() => {
	expect(checkedUrlCount).toBeGreaterThan(50);
});

async function lookupOf(answer: unknown, status = 200) {
	const {unfurler, fetcher} = setup();
	unfurler.answerWith(() => jsonAnswer(answer, status));
	const result = await fetcher.lookup(HADES_APP_ID);
	expect(unfurler.requests).toHaveLength(1);
	return result;
}

/** The fetcher's verdict on one image the primary host answers with. */
async function imageOf(bytes: Buffer, overrides: Parameters<typeof metadataFor>[1] = {}) {
	const {media, fetcher} = setup();
	const answer = await metadataFor(bytes, overrides);
	media.answerWith(() => answer);
	const result = await fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON);
	expect(media.externalRequests.map((r) => r.url)).toEqual([PRIMARY]);
	return result;
}

function decodedInputJson(url: URL): unknown {
	return JSON.parse(url.searchParams.get('input_json') ?? 'null');
}

describe('SteamIconFetcher.lookup', () => {
	it('lookup_reads_the_recorded_answer', async () => {
		const {unfurler, fetcher} = setup();
		expect(await fetcher.lookup(HADES_APP_ID)).toEqual({
			kind: 'icon',
			communityIcon: HADES_COMMUNITY_ICON,
			libraryCapsule: 'library_600x900.jpg',
		});
		expect(unfurler.requests).toEqual([
			{method: 'GET', url: buildLookupUrl(HADES_APP_ID).href, headers: [['accept', 'application/json']], body: null},
		]);
	});

	it('recorded_unknown_answers_are_none_unknown', async () => {
		// Steam's real answer for an id it does not know: `id` is the asked id, `appid` is 0, `success: 15`.
		for (const [appId, fixture] of [
			[1, 'steam_getitems_1.json'],
			[4_000_000_001, 'steam_getitems_4000000001.json'],
		] as const) {
			const {unfurler, fetcher} = setup();
			unfurler.answerWith(() => jsonAnswer(loadSteamFixtureText(fixture)));
			expect(await fetcher.lookup(appId), fixture).toEqual({kind: 'none', reason: 'unknown'});
		}
	});

	it('success_15_is_none_unknown_whatever_appid_says', async () => {
		for (const appid of [0, HADES_APP_ID, undefined, null, 431960]) {
			const answer = {response: {store_items: [{item_type: 0, id: HADES_APP_ID, success: 15, visible: false, appid}]}};
			expect(await lookupOf(answer), String(appid)).toEqual({kind: 'none', reason: 'unknown'});
		}
	});

	it('the_recorded_content_type_with_charset_is_accepted', async () => {
		for (const contentType of [
			'application/json; charset=UTF-8',
			'application/json;charset=utf-8',
			'Application/JSON; charset=UTF-8',
			'application/json',
		]) {
			const {unfurler, fetcher} = setup();
			unfurler.answerWith(() => ({
				status: 200,
				headers: [['Content-Type', contentType]],
				body: loadSteamFixtureText('steam_getitems_1145360.json'),
			}));
			expect(await fetcher.lookup(HADES_APP_ID), contentType).toEqual({
				kind: 'icon',
				communityIcon: HADES_COMMUNITY_ICON,
				libraryCapsule: 'library_600x900.jpg',
			});
		}
	});

	it('visible_false_is_none_invisible', async () => {
		const answer = hades();
		hadesItem(answer).visible = false;
		expect(await lookupOf(answer)).toEqual({kind: 'none', reason: 'invisible'});
	});

	it('visible_not_a_boolean_is_failed_shape', async () => {
		for (const visible of [undefined, null, 'true', 'false', 1, 0]) {
			const answer = hades();
			hadesItem(answer).visible = visible;
			expect(await lookupOf(answer), String(visible)).toEqual({kind: 'failed', reason: 'shape'});
		}
	});

	it('missing_community_icon_is_none', async () => {
		const noField = hades();
		delete (hadesItem(noField).assets as Record<string, unknown>).community_icon;
		expect(await lookupOf(noField)).toEqual({kind: 'none', reason: 'no_icon'});
		const noAssets = hades();
		delete hadesItem(noAssets).assets;
		expect(await lookupOf(noAssets)).toEqual({kind: 'none', reason: 'no_icon'});
		const empty = hades();
		(hadesItem(empty).assets as Record<string, unknown>).community_icon = '';
		expect(await lookupOf(empty)).toEqual({kind: 'none', reason: 'no_icon'});
		const nullIcon = hades();
		(hadesItem(nullIcon).assets as Record<string, unknown>).community_icon = null;
		expect(await lookupOf(nullIcon)).toEqual({kind: 'none', reason: 'no_icon'});
	});

	it('assets_not_an_object_is_failed_shape', async () => {
		for (const assets of ['x', 42, [], null]) {
			const answer = hades();
			hadesItem(answer).assets = assets;
			expect(await lookupOf(answer), JSON.stringify(assets)).toEqual({kind: 'failed', reason: 'shape'});
		}
	});

	it('non_hex_or_39_char_icon_is_failed_bad_icon', async () => {
		const hostile = [
			HADES_COMMUNITY_ICON.slice(1),
			`${HADES_COMMUNITY_ICON}0`,
			HADES_COMMUNITY_ICON.toUpperCase(),
			`${HADES_COMMUNITY_ICON.slice(0, 39)}g`,
			// Path characters, and a URL in place of the hash.
			`../../../../evil.example/${HADES_COMMUNITY_ICON.slice(0, 15)}`,
			`${HADES_COMMUNITY_ICON.slice(0, 20)}/../${HADES_COMMUNITY_ICON.slice(0, 16)}`,
			'https://evil.example/x.jpg',
			`${HADES_COMMUNITY_ICON}?x=1`,
			`${HADES_COMMUNITY_ICON}\n`,
			42,
			{url: 'https://evil.example/x.jpg'},
		];
		for (const icon of hostile) {
			const answer = hades();
			(hadesItem(answer).assets as Record<string, unknown>).community_icon = icon;
			expect(await lookupOf(answer), JSON.stringify(icon)).toEqual({kind: 'failed', reason: 'bad_icon'});
		}
	});

	it('other_appid_in_a_success_1_answer_is_failed_app_mismatch', async () => {
		for (const appid of [431960, 0, String(HADES_APP_ID), undefined, null]) {
			const answer = hades();
			hadesItem(answer).appid = appid;
			expect(await lookupOf(answer), String(appid)).toEqual({kind: 'failed', reason: 'app_mismatch'});
		}
	});

	it('an_item_for_another_id_is_failed_app_mismatch', async () => {
		// The item is matched by `id`, the asked id: an answer about another id says nothing about this one,
		// "unknown" included.
		for (const id of [431960, 1, String(HADES_APP_ID), undefined, null]) {
			const known = hades();
			hadesItem(known).id = id;
			expect(await lookupOf(known), `known ${String(id)}`).toEqual({kind: 'failed', reason: 'app_mismatch'});
			const unknown = JSON.parse(loadSteamFixtureText('steam_getitems_1.json')) as SteamGetItemsAnswer;
			hadesItem(unknown).id = id;
			expect(await lookupOf(unknown), `unknown ${String(id)}`).toEqual({kind: 'failed', reason: 'app_mismatch'});
		}
	});

	it('the_item_for_the_asked_id_is_found_among_others', async () => {
		const answer = hades();
		const other = {...hadesItem(answer), id: 431960, appid: 431960};
		answer.response.store_items.unshift(other);
		expect(await lookupOf(answer)).toEqual({
			kind: 'icon',
			communityIcon: HADES_COMMUNITY_ICON,
			libraryCapsule: 'library_600x900.jpg',
		});
	});

	it('unexpected_shape_is_failed_shape', async () => {
		for (const answer of [
			{response: {store_items: []}},
			{response: {store_items: {}}},
			{response: {store_items: ['x']}},
			{response: {}},
			{response: []},
			{},
			null,
			[1145360],
			'x',
			42,
		]) {
			expect(await lookupOf(JSON.stringify(answer)), JSON.stringify(answer)).toEqual({
				kind: 'failed',
				reason: 'shape',
			});
		}
	});

	it('any_other_success_code_is_failed_success_code', async () => {
		for (const success of [0, 2, 16, 20, 84, '1', '15', null, undefined]) {
			const answer = hades();
			hadesItem(answer).success = success;
			expect(await lookupOf(answer), String(success)).toEqual({kind: 'failed', reason: 'success_code'});
		}
	});

	it('broken_json_is_failed_not_json', async () => {
		for (const body of ['<html>Steam is down</html>', '', '{"response":', '{response: {}}']) {
			expect(await lookupOf(body), body).toEqual({kind: 'failed', reason: 'not_json'});
		}
	});

	it('wrong_content_type_is_failed_content_type', async () => {
		for (const headers of [[['content-type', 'text/html']], [['content-type', 'image/jpeg']], []] as Array<
			Array<[string, string]>
		>) {
			const {unfurler, fetcher} = setup();
			unfurler.answerWith(() => ({status: 200, headers, body: loadSteamFixtureText('steam_getitems_1145360.json')}));
			expect(await fetcher.lookup(HADES_APP_ID)).toEqual({kind: 'failed', reason: 'content_type'});
		}
	});

	it('answer_over_64_kib_is_failed_too_large', async () => {
		const answer = hades();
		hadesItem(answer).name = 'x'.repeat(STEAM_LOOKUP_MAX_BYTES);
		expect(await lookupOf(answer)).toEqual({kind: 'failed', reason: 'too_large'});
		// Counted in bytes, not UTF-16 units: 30k three-byte characters are over 64 KiB.
		const multibyte = hades();
		hadesItem(multibyte).name = '€'.repeat(30_000);
		expect(await lookupOf(multibyte)).toEqual({kind: 'failed', reason: 'too_large'});
	});

	it('every_non_200_non_3xx_status_is_failed_status', async () => {
		for (const status of [100, 201, 202, 204, 206, 400, 401, 403, 404, 410, 418, 429, 500, 502, 503, 504, 599]) {
			expect(await lookupOf(hades(), status), String(status)).toEqual({kind: 'failed', reason: 'status'});
		}
	});

	it('3xx_is_failed_redirect', async () => {
		for (const status of [300, 301, 302, 303, 304, 307, 308]) {
			const {unfurler, fetcher} = setup();
			unfurler.answerWith(() => ({
				status,
				headers: [
					['location', 'https://evil.example/IStoreBrowseService/GetItems/v1'],
					['content-type', 'application/json'],
				],
				body: loadSteamFixtureText('steam_getitems_1145360.json'),
			}));
			expect(await fetcher.lookup(HADES_APP_ID)).toEqual({kind: 'failed', reason: 'redirect'});
			// The Location is never followed.
			expect(unfurler.requests).toHaveLength(1);
		}
	});

	it('transport_error_and_timeout_are_failed_transport', async () => {
		const errors = [
			new BadGatewayError({message: '[nats-unfurl] fetch failed: request timed out'}),
			new GatewayTimeoutError({message: '[nats-unfurl] unfurl service did not answer in time'}),
			new Error('socket hang up'),
		];
		for (const error of errors) {
			const {unfurler, fetcher} = setup();
			unfurler.answerWith(() => {
				throw error;
			});
			expect(await fetcher.lookup(HADES_APP_ID)).toEqual({kind: 'failed', reason: 'transport'});
		}
	});

	it('lookup_url_is_built_from_integer_and_constants', () => {
		for (const appid of [HADES_APP_ID, STEAM_APP_ID_MAX]) {
			const url = buildLookupUrl(appid);
			expect(`${url.origin}${url.pathname}`).toBe('https://api.steampowered.com/IStoreBrowseService/GetItems/v1');
			expect([...url.searchParams.keys()]).toEqual(['input_json']);
			expect(decodedInputJson(url)).toEqual({
				ids: [{appid}],
				context: {language: 'english', country_code: 'US'},
				data_request: {include_assets: true},
			});
		}
		for (const bad of [0, -1, STEAM_APP_ID_MAX + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => buildLookupUrl(bad), String(bad)).toThrow(GameIconUrlRefused);
		}
	});

	it('bad_app_id_requests_nothing', async () => {
		const {unfurler, media, fetcher} = setup();
		await expect(fetcher.lookup(0)).rejects.toThrow(GameIconUrlRefused);
		await expect(fetcher.fetchImage(1.5, HADES_COMMUNITY_ICON)).rejects.toThrow(GameIconUrlRefused);
		expect(unfurler.requests).toEqual([]);
		expect(media.externalRequests).toEqual([]);
	});

	it('on_request_reports_each_lookup_before_it_is_sent', async () => {
		const {unfurler, fetcher, reported} = setup();
		unfurler.answerWith(() => {
			// Reported before the request goes out, not after it answers.
			expect(reported).toEqual(['lookup']);
			return jsonAnswer(hades());
		});
		await fetcher.lookup(HADES_APP_ID);
		expect(reported).toEqual(['lookup']);
		unfurler.answerWith(() => {
			throw new Error('socket hang up');
		});
		expect(await fetcher.lookup(HADES_APP_ID)).toEqual({kind: 'failed', reason: 'transport'});
		expect(reported).toEqual(['lookup', 'lookup']);
		await expect(fetcher.lookup(0)).rejects.toThrow(GameIconUrlRefused);
		expect(reported).toEqual(['lookup', 'lookup']);
	});

	it('a_fetcher_without_on_request_still_works', async () => {
		const unfurler = new FakeSteamUnfurler();
		const fetcher = new SteamIconFetcher(unfurler, new FakeSteamMedia());
		expect(await fetcher.lookup(HADES_APP_ID)).toMatchObject({kind: 'icon'});
	});
});

describe('SteamIconFetcher.fetchImage', () => {
	it('image_url_is_fastly_community_assets_then_akamai', () => {
		const [primary, fallback] = buildImageUrls(HADES_APP_ID, HADES_COMMUNITY_ICON);
		expect(primary.href).toBe(PRIMARY);
		expect(fallback.href).toBe(FALLBACK);
	});

	it('image_urls_refuse_a_hash_that_is_not_40_hex', () => {
		for (const icon of [
			'',
			HADES_COMMUNITY_ICON.slice(1),
			HADES_COMMUNITY_ICON.toUpperCase(),
			`../${HADES_COMMUNITY_ICON.slice(3)}`,
			'https://evil.example/x.jpg',
			`${HADES_COMMUNITY_ICON}#`,
		]) {
			expect(() => buildImageUrls(HADES_APP_ID, icon), icon).toThrow(GameIconUrlRefused);
		}
	});

	it('hostile_hash_requests_nothing', async () => {
		const {media, fetcher} = setup();
		await expect(fetcher.fetchImage(HADES_APP_ID, '../../evil.example/x')).rejects.toThrow(GameIconUrlRefused);
		await expect(fetcher.fetchImage(HADES_APP_ID, 'https://evil.example/x.jpg')).rejects.toThrow(GameIconUrlRefused);
		expect(media.externalRequests).toEqual([]);
	});

	it('accepts_a_32px_jpeg', async () => {
		const bytes = await testImage(32, 32, 'jpeg');
		const {media, fetcher} = setup();
		const answer = await metadataFor(bytes);
		media.answerWith(() => answer);
		expect(await fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toEqual({
			kind: 'ok',
			bytes,
			width: 32,
			height: 32,
		});
		expect(media.externalRequests).toEqual([
			{type: 'external', url: PRIMARY, with_base64: true, nsfw: 'block', follow_redirects: false},
		]);
	});

	it('every_image_request_refuses_redirects_and_has_a_short_timeout', async () => {
		const good = await metadataFor(await testImage(32, 32, 'jpeg'));
		const {media, fetcher} = setup();
		media.answerWith((url) => (url === PRIMARY ? null : good));
		expect(await fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toMatchObject({kind: 'ok'});
		expect(media.externalRequests.map((r) => r.url)).toEqual([PRIMARY, FALLBACK]);
		for (const request of media.externalRequests) {
			expect(request.follow_redirects).toBe(false);
		}
		expect(STEAM_IMAGE_REQUEST_TIMEOUT_MS).toBe(5_000);
		expect(media.externalOptions).toEqual([
			{sizeBytes: 65_536, timeoutMs: STEAM_IMAGE_REQUEST_TIMEOUT_MS},
			{sizeBytes: 65_536, timeoutMs: STEAM_IMAGE_REQUEST_TIMEOUT_MS},
		]);
	});

	it('a_redirect_the_proxy_refused_is_failed_and_tries_the_fallback_once', async () => {
		// With follow_redirects false the proxy answers a 3xx with a 502, which the media service reads as null.
		const {media, fetcher, reported} = setup();
		media.answerWith(() => null);
		expect(await fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toEqual({
			kind: 'failed',
			reason: 'transport',
		});
		expect(media.externalRequests.map((r) => r.url)).toEqual([PRIMARY, FALLBACK]);
		expect(reported).toEqual(['image', 'image']);
	});

	it('on_request_reports_each_image_request', async () => {
		const good = await metadataFor(await testImage(32, 32, 'jpeg'));
		const one = setup();
		one.media.answerWith(() => {
			expect(one.reported).toEqual(['image']);
			return good;
		});
		expect(await one.fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toMatchObject({kind: 'ok'});
		expect(one.reported).toEqual(['image']);

		const two = setup();
		two.media.answerWith((url) => {
			if (url === PRIMARY) throw new Error('connect ECONNREFUSED');
			return good;
		});
		expect(await two.fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toMatchObject({kind: 'ok'});
		expect(two.reported).toEqual(['image', 'image']);

		const refused = setup();
		await expect(refused.fetcher.fetchImage(HADES_APP_ID, 'https://evil.example/x.jpg')).rejects.toThrow(
			GameIconUrlRefused,
		);
		expect(refused.reported).toEqual([]);
	});

	it('accepts_png_and_webp_at_both_edge_bounds', async () => {
		for (const [edge, format] of [
			[16, 'png'],
			[256, 'webp'],
		] as const) {
			expect(await imageOf(await testImage(edge, edge, format))).toMatchObject({kind: 'ok', width: edge, height: edge});
		}
	});

	it('non_square_is_failed', async () => {
		expect(await imageOf(await testImage(32, 31, 'png'))).toEqual({kind: 'failed', reason: 'not_square'});
		expect(await imageOf(await testImage(460, 215, 'jpeg'))).toEqual({kind: 'failed', reason: 'not_square'});
		// A proxy answer that claims square does not override the bytes.
		expect(await imageOf(await testImage(40, 32, 'png'), {width: 32, height: 32})).toEqual({
			kind: 'failed',
			reason: 'not_square',
		});
	});

	it('15px_and_257px_are_failed_edge', async () => {
		expect(await imageOf(await testImage(15, 15, 'png'))).toEqual({kind: 'failed', reason: 'edge'});
		const big = await testImage(257, 257, 'jpeg');
		expect(big.length).toBeLessThan(65_536);
		expect(await imageOf(big)).toEqual({kind: 'failed', reason: 'edge'});
	});

	it('over_64_kib_is_failed_too_large', async () => {
		const bytes = Buffer.concat([await testImage(32, 32, 'png'), Buffer.alloc(65_536)]);
		expect(await imageOf(bytes)).toEqual({kind: 'failed', reason: 'too_large'});
		// The proxy's size alone is enough, and so are the bytes alone.
		expect(await imageOf(await testImage(32, 32, 'png'), {size: 65_537})).toEqual({
			kind: 'failed',
			reason: 'too_large',
		});
		expect(await imageOf(bytes, {size: 1_000})).toEqual({kind: 'failed', reason: 'too_large'});
	});

	it('animated_webp_and_gif_are_failed', async () => {
		for (const format of ['webp', 'gif'] as const) {
			const bytes = await animatedImage(32, format);
			expect(await imageOf(bytes), format).toEqual({kind: 'failed', reason: 'animated'});
			// Also when the proxy says it is still.
			expect(await imageOf(bytes, {animated: false}), format).toEqual({kind: 'failed', reason: 'animated'});
		}
		// A still GIF is not an accepted format.
		expect(await imageOf(await testImage(32, 32, 'gif'))).toEqual({kind: 'failed', reason: 'format'});
	});

	it('apng_is_failed_animated', async () => {
		const apng = await handMadeApng(32);
		// sharp reads it as a still 32 px PNG, so only the `acTL` scan can refuse it.
		const decoded = await metadataFor(apng);
		expect(decoded).toMatchObject({format: 'png', width: 32, height: 32, animated: false});
		expect(apng.includes(Buffer.from('acTL', 'latin1'))).toBe(true);
		expect(await imageOf(apng)).toEqual({kind: 'failed', reason: 'animated'});
		// The same PNG without its animation chunks is accepted.
		expect(await imageOf(await testImage(32, 32, 'png'))).toMatchObject({kind: 'ok'});
	});

	it('avif_svg_are_failed_format', async () => {
		expect(await imageOf(await testImage(32, 32, 'avif'))).toEqual({kind: 'failed', reason: 'format'});
		const svg = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32"/></svg>',
		);
		expect(await imageOf(svg)).toEqual({kind: 'failed', reason: 'format'});
		// An SVG the proxy calls a PNG is still refused: the bytes decide.
		expect(await imageOf(svg, {format: 'png', content_type: 'image/png'})).toEqual({kind: 'failed', reason: 'format'});
	});

	it('wrong_content_type_is_failed_format', async () => {
		const png = await testImage(32, 32, 'png');
		for (const content_type of ['text/html', 'image/svg+xml', 'application/octet-stream']) {
			expect(await imageOf(png, {content_type}), content_type).toEqual({kind: 'failed', reason: 'format'});
		}
		expect(await imageOf(png, {format: 'gif'})).toEqual({kind: 'failed', reason: 'format'});
		const junk = Buffer.from('not an image at all');
		const junkAnswer = {...(await metadataFor(png)), size: junk.length, base64: junk.toString('base64')};
		const {media, fetcher} = setup();
		media.answerWith(() => junkAnswer);
		expect(await fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toEqual({kind: 'failed', reason: 'format'});
		expect(await imageOf(png, {base64: undefined})).toEqual({kind: 'failed', reason: 'format'});
	});

	it('nsfw_verdict_is_failed_nsfw', async () => {
		const bytes = await testImage(32, 32, 'jpeg');
		expect(await imageOf(bytes, {nsfw: true})).toEqual({kind: 'failed', reason: 'nsfw'});
		// The real media service throws on a block verdict.
		const {media, fetcher} = setup();
		media.answerWith(() => {
			throw new ExplicitContentCannotBeSentError(0.99);
		});
		expect(await fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toEqual({kind: 'failed', reason: 'nsfw'});
		expect(media.externalRequests.map((r) => r.url)).toEqual([PRIMARY]);
	});

	it('fallback_host_used_only_after_primary_transport_or_5xx', async () => {
		const good = await metadataFor(await testImage(32, 32, 'jpeg'));

		// The proxy could not fetch the primary (it answers no metadata for transport errors and upstream 5xx).
		const fallen = setup();
		fallen.media.answerWith((url) => (url === PRIMARY ? null : good));
		expect(await fallen.fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toMatchObject({kind: 'ok'});
		expect(fallen.media.externalRequests.map((r) => r.url)).toEqual([PRIMARY, FALLBACK]);

		const thrown = setup();
		thrown.media.answerWith((url) => {
			if (url === PRIMARY) throw new Error('connect ECONNREFUSED');
			return good;
		});
		expect(await thrown.fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toMatchObject({kind: 'ok'});
		expect(thrown.media.externalRequests.map((r) => r.url)).toEqual([PRIMARY, FALLBACK]);

		const both = setup();
		expect(await both.fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toEqual({
			kind: 'failed',
			reason: 'transport',
		});
		expect(both.media.externalRequests.map((r) => r.url)).toEqual([PRIMARY, FALLBACK]);

		// A bad image from the primary is final: the fallback serves the same bytes.
		for (const overrides of [{nsfw: true}, {format: 'avif', content_type: 'image/avif'}]) {
			const bad = setup();
			const badAnswer = await metadataFor(await testImage(32, 32, 'jpeg'), overrides);
			bad.media.answerWith(() => badAnswer);
			expect(await bad.fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toMatchObject({kind: 'failed'});
			expect(bad.media.externalRequests.map((r) => r.url)).toEqual([PRIMARY]);
		}
		const notSquare = setup();
		const notSquareAnswer = await metadataFor(await testImage(32, 16, 'jpeg'));
		notSquare.media.answerWith(() => notSquareAnswer);
		expect(await notSquare.fetcher.fetchImage(HADES_APP_ID, HADES_COMMUNITY_ICON)).toEqual({
			kind: 'failed',
			reason: 'not_square',
		});
		expect(notSquare.media.externalRequests.map((r) => r.url)).toEqual([PRIMARY]);
	});
});

describe('SteamIconFetcher hostile answers', () => {
	it('answer_urls_are_never_fetched', async () => {
		const evil = 'https://evil.example/x.jpg';
		const answer = hades();
		const item = hadesItem(answer);
		for (const key of Object.keys(item)) {
			if (typeof item[key] === 'string') item[key] = evil;
		}
		const assets = item.assets as Record<string, unknown>;
		for (const key of Object.keys(assets)) {
			if (key !== 'community_icon') assets[key] = evil;
		}
		Object.assign(assets, {
			asset_url_format: evil,
			community_icon_url: evil,
			icon: evil,
			url: evil,
			redirect: evil,
		});
		Object.assign(item, {store_url_path: evil, icon_url: evil, image: evil});

		const {unfurler, media, fetcher} = setup();
		unfurler.answerWith(() => jsonAnswer(answer));
		const good = await metadataFor(await testImage(32, 32, 'jpeg'));
		media.answerWith(() => good);

		const lookup = await fetcher.lookup(HADES_APP_ID);
		// A URL in `library_capsule` is no file name: no cover, and the icon stands.
		expect(lookup).toEqual({kind: 'icon', communityIcon: HADES_COMMUNITY_ICON, libraryCapsule: null});
		if (lookup.kind !== 'icon') throw new Error('unreachable');
		expect(await fetcher.fetchImage(HADES_APP_ID, lookup.communityIcon)).toMatchObject({kind: 'ok'});
		expect(unfurler.requests.map((r) => r.url)).toEqual([buildLookupUrl(HADES_APP_ID).href]);
		expect(media.externalRequests.map((r) => r.url)).toEqual([PRIMARY]);

		// And with the evil URL in place of the hash, nothing past the lookup is requested.
		assets.community_icon = evil;
		const refused = setup();
		refused.unfurler.answerWith(() => jsonAnswer(answer));
		expect(await refused.fetcher.lookup(HADES_APP_ID)).toEqual({kind: 'failed', reason: 'bad_icon'});
		expect(refused.media.externalRequests).toEqual([]);
	});

	it('assert_allowed_steam_url_refuses_anything_else', () => {
		for (const host of STEAM_ALLOWED_HOSTS) {
			expect(() => assertAllowedSteamUrl(new URL(`https://${host}/x`))).not.toThrow();
		}
		const refused = [
			'http://api.steampowered.com/x',
			'https://evil.example/x',
			'https://api.steampowered.com.evil.example/x',
			'https://evil.example.api.steampowered.com/x',
			'https://steampowered.com/x',
			'https://api.steampowered.com:8443/x',
			'https://user@api.steampowered.com/x',
			'https://user:pass@shared.fastly.steamstatic.com/x',
			'https://shared.fastly.steamstatic.com/x#frag',
			'https://shared.fastly.steamstatic.com/x#',
			'ftp://cdn.akamai.steamstatic.com/x',
			'https://23.0.0.1/x',
			'https://[::1]/x',
		];
		for (const url of refused) {
			expect(() => assertAllowedSteamUrl(new URL(url)), url).toThrow(GameIconUrlRefused);
		}
	});

	it('each_request_kind_has_its_own_hosts', () => {
		expect([...STEAM_LOOKUP_HOSTS, ...STEAM_IMAGE_HOSTS].sort()).toEqual([...STEAM_ALLOWED_HOSTS].sort());
		expect(() => assertAllowedSteamUrl(buildLookupUrl(HADES_APP_ID), STEAM_LOOKUP_HOSTS)).not.toThrow();
		for (const url of buildImageUrls(HADES_APP_ID, HADES_COMMUNITY_ICON)) {
			expect(() => assertAllowedSteamUrl(url, STEAM_IMAGE_HOSTS), url.href).not.toThrow();
			expect(() => assertAllowedSteamUrl(url, STEAM_LOOKUP_HOSTS), url.href).toThrow(GameIconUrlRefused);
		}
		expect(() => assertAllowedSteamUrl(buildLookupUrl(HADES_APP_ID), STEAM_IMAGE_HOSTS)).toThrow(GameIconUrlRefused);
		expect(() => assertAllowedSteamUrl(new URL('https://api.steampowered.com/x.jpg'), STEAM_IMAGE_HOSTS)).toThrow(
			GameIconUrlRefused,
		);
	});

	it('an_image_request_to_the_lookup_host_is_refused_before_it_is_sent', async () => {
		const {media, fetcher, reported} = setup();
		const lookupHostImage = new URL(
			`https://api.steampowered.com/community_assets/images/apps/${HADES_APP_ID}/${HADES_COMMUNITY_ICON}.jpg`,
		);
		await expect(fetcher['fetchOne'](lookupHostImage)).rejects.toThrow(GameIconUrlRefused);
		expect(media.externalRequests).toEqual([]);
		expect(reported).toEqual([]);
	});
});
