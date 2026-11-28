// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `POST /game-icons/steam/lookup`, the caller's own lookup (spec 6.7, plan Decision 11, amended 2026-11-28: the
 * id travels in the body so it never reaches an access log): it answers what is stored and never asks Steam.
 * Steam is `FakeSteam` throughout; nothing here opens a socket.
 */

import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import type {GameIconService} from '@app/api/game_icons/GameIconService';
import {SteamIconFetcher} from '@app/api/game_icons/SteamIconFetcher';
import {FakeSteamMedia, FakeSteamUnfurler, HADES_APP_ID, metadataFor} from '@app/api/game_icons/tests/FakeSteam';
import {
	iconRow,
	RecordingLogger,
	steamAnswersIconFor,
	steamIconBytes,
} from '@app/api/game_icons/tests/GameIconServiceKit';
import {getKVClient} from '@app/api/middleware/ServiceRegistry';
import {
	createGameIconService,
	getGameIconRepository,
	setInjectedGameIconService,
} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {RecordingWorkerService} from '@app/api/test/RecordingWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import type {GameIconState} from '@fluxer/constants/src/GameIconConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import type {OwnGameIconResponse} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from 'vitest';

const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const HASH = '3f9c0a7d12e4b8a6';

describe('POST /game-icons/steam/lookup', () => {
	let harness: ApiTestHarness;
	let unfurler: FakeSteamUnfurler;
	let media: FakeSteamMedia;
	let worker: RecordingWorkerService;
	let service: GameIconService;
	const logger = new RecordingLogger();

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		unfurler = new FakeSteamUnfurler((request) => steamAnswersIconFor(request));
		const image = await metadataFor(await steamIconBytes());
		media = new FakeSteamMedia(() => image);
		worker = new RecordingWorkerService();
		service = createGameIconService(getKVClient(), {fetcher: new SteamIconFetcher(unfurler, media), worker, logger});
		setInjectedGameIconService(service);
	});

	afterEach(async () => {
		await service.whenIdle();
		setInjectedGameIconService(undefined);
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	function steamRequests(): number {
		return unfurler.requests.length + media.externalRequests.length;
	}

	/** The lookup with `{app_id: appId}` as its body; `appId` is sent as given, strings and floats included. */
	function lookup(account: TestAccount, appId: unknown) {
		return createBuilder<OwnGameIconResponse>(harness, account.token)
			.post('/game-icons/steam/lookup')
			.body({app_id: appId});
	}

	async function storeRow(appId: number, state: GameIconState): Promise<void> {
		await getGameIconRepository().upsert(iconRow(BigInt(appId), state === 'ok' ? {hash: HASH} : {state, hash: null}));
	}

	async function limitAdmin(): Promise<TestAccount> {
		return setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
	}

	/** Runs `body` under the limit rules `change` makes of the current ones, then restores them. */
	async function withLimitRules(
		change: (config: LimitConfigSnapshot) => LimitConfigSnapshot,
		body: () => Promise<void>,
	): Promise<void> {
		const admin = await limitAdmin();
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (config: LimitConfigSnapshot) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions: config.traitDefinitions, rules: config.rules}})
				.expect(HTTP_STATUS.OK)
				.execute();
		};
		await write(change(current.limit_config));
		try {
			await body();
		} finally {
			await write(current.limit_config);
		}
	}

	function iconsOffForEveryone(config: LimitConfigSnapshot): LimitConfigSnapshot {
		return {
			traitDefinitions: config.traitDefinitions,
			rules: [
				...config.rules.map((rule) => ({...rule, limits: {...rule.limits, feature_game_icons: 0}})),
				{id: 'icons_off', limits: {feature_game_icons: 0}},
			],
		};
	}

	/** Off for everyone, on again for users with the trait `icons` (trait rules only raise a limit). */
	function iconsOnlyForTrait(config: LimitConfigSnapshot): LimitConfigSnapshot {
		const off = iconsOffForEveryone(config);
		return {
			traitDefinitions: [...new Set([...config.traitDefinitions, 'icons'])],
			rules: [...off.rules, {id: 'icons_on', filters: {traits: ['icons']}, limits: {feature_game_icons: 1}}],
		};
	}

	async function unknownRoute(account: TestAccount): Promise<{status: number; text: string}> {
		const {response, text} = await createBuilder(harness, account.token)
			.post('/game-icons-no-such-route/steam/lookup')
			.body({app_id: 1})
			.executeRaw();
		return {status: response.status, text};
	}

	it('own_lookup_answers_stored_icon', async () => {
		const account = await createTestAccount(harness);
		await storeRow(HADES_APP_ID, 'ok');
		expect(await lookup(account, HADES_APP_ID).expect(HTTP_STATUS.OK).execute()).toEqual({
			icon: {source: 'steam', hash: HASH},
		});
		expect(steamRequests()).toBe(0);
	});

	it('own_lookup_answers_null_for_unknown_none_failed_blocked', async () => {
		const account = await createTestAccount(harness);
		await storeRow(11, 'none');
		await storeRow(12, 'failed');
		await storeRow(13, 'blocked');
		// 10 is never seen. The four answers are the same bytes: the route tells nobody why there is no icon.
		const answers = new Set<string>();
		for (const appId of [10, 11, 12, 13]) {
			const {response, text} = await lookup(account, appId).executeRaw();
			expect(response.status, String(appId)).toBe(HTTP_STATUS.OK);
			answers.add(text);
		}
		expect([...answers]).toEqual([JSON.stringify({icon: null})]);
		expect(steamRequests()).toBe(0);
	});

	it('own_lookup_never_fetches', async () => {
		const account = await createTestAccount(harness);
		expect(await lookup(account, 77).expect(HTTP_STATUS.OK).execute()).toEqual({icon: null});
		expect(await getGameIconRepository().get('steam', 77n)).toBeNull();
		// A stored row past its check time is answered as it is: no refresh is queued either.
		await getGameIconRepository().upsert(iconRow(78n, {hash: HASH, next_check_at: new Date(Date.now() - 1)}));
		expect(await lookup(account, 78).expect(HTTP_STATUS.OK).execute()).toEqual({icon: {source: 'steam', hash: HASH}});
		await service.whenIdle();
		expect(steamRequests()).toBe(0);
		expect(worker.jobs).toEqual([]);
	});

	it('own_lookup_is_404_when_feature_0_for_caller', async () => {
		const account = await createTestAccount(harness);
		const other = await createTestAccount(harness);
		await storeRow(HADES_APP_ID, 'ok');
		const admin = await limitAdmin();
		await createBuilder(harness, admin.token)
			.put(`/admin/users/${other.userId}/traits`)
			.body({traits: ['icons']})
			.expect(HTTP_STATUS.OK)
			.execute();
		await withLimitRules(iconsOnlyForTrait, async () => {
			const unknown = await unknownRoute(account);
			expect(unknown.status).toBe(HTTP_STATUS.NOT_FOUND);
			expect(JSON.parse(unknown.text)).toMatchObject({code: APIErrorCodes.NOT_FOUND});
			// A good id and a bad one alike: the route answers as if it did not exist, before the body is read.
			for (const appId of [HADES_APP_ID, 'abc', String(HADES_APP_ID), 1.5, undefined]) {
				const {response, text} = await lookup(account, appId).executeRaw();
				expect({status: response.status, text}, String(appId)).toEqual(unknown);
			}
			// The trait holder still gets the icon.
			expect(await lookup(other, HADES_APP_ID).expect(HTTP_STATUS.OK).execute()).toEqual({
				icon: {source: 'steam', hash: HASH},
			});
		});
		await withLimitRules(iconsOffForEveryone, async () => {
			const {response, text} = await lookup(other, HADES_APP_ID).executeRaw();
			expect({status: response.status, text}).toEqual(await unknownRoute(other));
		});
		expect(steamRequests()).toBe(0);
	});

	it('own_lookup_refuses_bad_ids', async () => {
		const account = await createTestAccount(harness);
		// A strict integer: no strings (not even canonical digits), no floats, nothing out of range.
		const bad: Array<unknown> = [
			0,
			-1,
			4_294_967_296,
			1.5,
			String(HADES_APP_ID),
			'abc',
			'0x10',
			'1e3',
			null,
			undefined,
			true,
			[HADES_APP_ID],
			{id: HADES_APP_ID},
			Number.MAX_SAFE_INTEGER + 2,
		];
		for (const appId of bad) {
			await lookup(account, appId)
				.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
				.execute()
				.catch((error: unknown) => {
					throw new Error(`${JSON.stringify(appId)}: ${String(error)}`);
				});
		}
		expect(steamRequests()).toBe(0);
		expect(await lookup(account, 4_294_967_295).expect(HTTP_STATUS.OK).execute()).toEqual({icon: null});
		expect(await lookup(account, 1).expect(HTTP_STATUS.OK).execute()).toEqual({icon: null});
	});

	it('own_lookup_keeps_the_id_out_of_the_url', async () => {
		// The old `GET /game-icons/steam/{app_id}` is gone: an id in a path would land in edge access logs.
		const account = await createTestAccount(harness);
		await storeRow(HADES_APP_ID, 'ok');
		const {response} = await createBuilder(harness, account.token)
			.get(`/game-icons/steam/${HADES_APP_ID}`)
			.executeRaw();
		expect(response.status).toBe(HTTP_STATUS.NOT_FOUND);
		expect(await lookup(account, HADES_APP_ID).expect(HTTP_STATUS.OK).execute()).toEqual({
			icon: {source: 'steam', hash: HASH},
		});
	});

	it('own_lookup_needs_a_signed_in_user', async () => {
		await createBuilder(harness, '')
			.post('/game-icons/steam/lookup')
			.body({app_id: HADES_APP_ID})
			.expect(HTTP_STATUS.UNAUTHORIZED)
			.execute();
	});

	it('own_lookup_rate_limit_is_30_per_minute', async () => {
		const account = await createTestAccount(harness);
		const other = await createTestAccount(harness);
		const attempt = (who: TestAccount, appId: number) => lookup(who, appId).header(ENABLE_RATE_LIMITS, 'true');
		for (let index = 0; index < 30; index++) {
			await attempt(account, 100 + index)
				.expect(HTTP_STATUS.OK)
				.execute();
		}
		const {response, json} = await attempt(account, 200).expect(429).executeWithResponse();
		const body = json as unknown as {retry_after: number; global: boolean};
		expect(body.global).toBe(false);
		expect(body.retry_after).toBeGreaterThan(0);
		expect(response.headers.get('X-RateLimit-Limit')).toBe('30');
		// Per user: someone else still has their own 30.
		await attempt(other, 200).expect(HTTP_STATUS.OK).execute();
		expect(steamRequests()).toBe(0);
	});
});
