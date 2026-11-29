// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Game icons in the `validate_activities` RPC (spec 6.3, 6.5): the validator adds `icon` from the icon service
 * and never answers `steam_app_id`. Steam is `FakeSteam` throughout; nothing here opens a socket.
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createUserID} from '@app/api/BrandedTypes';
import {encodeGameCover, encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import type {GameIconService} from '@app/api/game_icons/GameIconService';
import {SteamIconFetcher} from '@app/api/game_icons/SteamIconFetcher';
import {
	FakeSteamMedia,
	FakeSteamUnfurler,
	HADES_APP_ID,
	isCoverUrl,
	jsonAnswer,
	metadataFor,
} from '@app/api/game_icons/tests/FakeSteam';
import {
	iconRow,
	RecordingLogger,
	serialiseLogEntry,
	steamAnswersIconFor,
	steamCoverBytes,
	steamIconBytes,
} from '@app/api/game_icons/tests/GameIconServiceKit';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import {getKVClient} from '@app/api/middleware/ServiceRegistry';
import {
	createGameIconService,
	getGameIconRepository,
	getUserRepository,
	setInjectedGameIconService,
} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {RecordingWorkerService} from '@app/api/test/RecordingWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {PresenceActivitiesValidator} from '@app/api/user/services/PresenceActivitiesValidator';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {GAME_ICON_VALIDATION_BUDGET_MS} from '@fluxer/constants/src/GameIconConstants';
import {ContentBlockedError} from '@fluxer/errors/src/domains/content/ContentBlockedError';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

interface ValidatedActivity {
	type: number;
	name: string;
	started_at?: number;
	icon?: {source: string; hash: string; cover?: string};
}

interface RpcValidateActivitiesResponse {
	type: 'validate_activities';
	data: {activities: Array<ValidatedActivity>};
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** A file of `packages/constants/fixtures/game_icons/`, shared with the gateway's eunit tests. */
function readSharedFixture(name: string): unknown {
	return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages/constants/fixtures/game_icons', name), 'utf8'));
}

/** Every RPC answer of this file, serialised: none may carry `steam_app_id`. */
const answers: Array<string> = [];

describe('validate_activities RPC with game icons', () => {
	let harness: ApiTestHarness;
	let unfurler: FakeSteamUnfurler;
	let media: FakeSteamMedia;
	let worker: RecordingWorkerService;
	let service: GameIconService;
	let hash: string;
	let cover: string;
	const logger = new RecordingLogger();

	beforeAll(async () => {
		harness = await createApiTestHarness();
		hash = (await encodeGameIcon(await steamIconBytes())).hash;
		cover = (await encodeGameCover(steamCoverBytes())).hash;
	});

	beforeEach(async () => {
		await harness.reset();
		unfurler = new FakeSteamUnfurler((request) => steamAnswersIconFor(request));
		const image = await metadataFor(await steamIconBytes());
		const cover = await metadataFor(steamCoverBytes());
		media = new FakeSteamMedia((url) => (isCoverUrl(url) ? cover : image));
		worker = new RecordingWorkerService();
		// The production wiring (`fetchingAllowed` follows the limits), with Steam replaced by the fakes.
		service = createGameIconService(getKVClient(), {
			fetcher: new SteamIconFetcher(unfurler, media),
			worker,
			logger,
		});
		setInjectedGameIconService(service);
	});

	afterEach(async () => {
		await service.whenIdle();
		setInjectedGameIconService(undefined);
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	function steamRequests(): number {
		return unfurler.requests.length + media.externalRequests.length;
	}

	async function validate(userId: string, activities: unknown): Promise<Array<ValidatedActivity>> {
		const result = await createBuilder<RpcValidateActivitiesResponse>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'validate_activities', user_id: userId, activities})
			.expect(HTTP_STATUS.OK)
			.execute();
		answers.push(JSON.stringify(result));
		return result.data.activities;
	}

	async function validateRaw(userId: string, activities: unknown): Promise<Response> {
		const {response, text} = await createBuilder(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'validate_activities', user_id: userId, activities})
			.executeRaw();
		answers.push(text);
		return response;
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

	async function setTraits(account: TestAccount, traits: Array<string>): Promise<void> {
		await createBuilder(harness, (await limitAdmin()).token)
			.put(`/admin/users/${account.userId}/traits`)
			.body({traits})
			.expect(HTTP_STATUS.OK)
			.execute();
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

	/** `feature_game_icons` at 0 in every rule and for everyone. */
	function iconsOffForEveryone(config: LimitConfigSnapshot): LimitConfigSnapshot {
		return {
			traitDefinitions: config.traitDefinitions,
			rules: [
				...config.rules.map((rule) => ({...rule, limits: {...rule.limits, feature_game_icons: 0}})),
				{id: 'icons_off', limits: {feature_game_icons: 0}},
			],
		};
	}

	it('rpc_with_steam_app_id_answers_icon', async () => {
		const account = await createTestAccount(harness);
		const startedAt = Date.now() - 60_000;
		const activities = await validate(account.userId, [
			{type: 0, name: 'Hades', started_at: startedAt, steam_app_id: HADES_APP_ID},
		]);
		// The cover is fetched after the icon row is written; one that is written quickly is in this answer too.
		expect(activities).toEqual([{type: 0, name: 'Hades', started_at: startedAt, icon: {source: 'steam', hash, cover}}]);
		await service.whenIdle();
		expect(unfurler.requests).toHaveLength(1);
		// The icon and the cover.
		expect(media.externalRequests).toHaveLength(2);
		// A second validation is served from the stored row: no Steam request.
		expect(await validate(account.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
			{type: 0, name: 'Hades', icon: {source: 'steam', hash, cover}},
		]);
		expect(steamRequests()).toBe(3);
	});

	it('rpc_matches_the_fixture_pair_the_gateway_tests_read', async () => {
		// `packages/constants/fixtures/game_icons/` (README there): the gateway eunit builds this request and
		// reads this answer, so the two sides cannot drift apart.
		const request = readSharedFixture('validate_activities_request.json') as {
			type: string;
			user_id: string;
			activities: Array<{steam_app_id: number}>;
		};
		const expected = readSharedFixture('validate_activities_response.json') as RpcValidateActivitiesResponse;
		const storedHash = expected.data.activities[0]!.icon!.hash;
		const storedCover = expected.data.activities[0]!.icon!.cover;
		expect(storedCover).toMatch(/^[0-9a-f]{16}$/);
		await getGameIconRepository().upsert(
			iconRow(BigInt(request.activities[0]!.steam_app_id), {
				hash: storedHash,
				cover_hash: storedCover ?? null,
				next_check_at: new Date(Date.now() + 60_000),
			}),
		);
		const account = await createTestAccount(harness);
		const {response, text} = await createBuilder(harness, '')
			.post('/test/rpc-session-init')
			.body({...request, user_id: account.userId})
			.executeRaw();
		answers.push(text);
		expect(response.status).toBe(HTTP_STATUS.OK);
		expect(JSON.parse(text)).toEqual(expected);
		expect(steamRequests()).toBe(0);
	});

	it('a client icon never reaches the answer', async () => {
		const account = await createTestAccount(harness);
		const forged = {source: 'steam', hash: '0123456789abcdef'};
		expect(await validate(account.userId, [{type: 0, name: 'Hades', icon: forged}])).toEqual([
			{type: 0, name: 'Hades'},
		]);
		expect(
			await validate(account.userId, [{type: 0, name: 'Hades', icon: forged, steam_app_id: HADES_APP_ID}]),
		).toEqual([{type: 0, name: 'Hades', icon: {source: 'steam', hash, cover}}]);
	});

	it('rpc_without_steam_app_id_is_byte_identical_to_today', async () => {
		const account = await createTestAccount(harness);
		const startedAt = Date.now() - 60_000;
		const {response, text} = await createBuilder(harness, '')
			.post('/test/rpc-session-init')
			.body({
				type: 'validate_activities',
				user_id: account.userId,
				activities: [{type: 0, name: ' Hades ', started_at: startedAt}],
			})
			.executeRaw();
		answers.push(text);
		expect(response.status).toBe(HTTP_STATUS.OK);
		expect(text).toBe(
			JSON.stringify({
				type: 'validate_activities',
				data: {activities: [{type: 0, name: 'Hades', started_at: startedAt}]},
			}),
		);
		expect(steamRequests()).toBe(0);
	});

	it('bad_steam_app_id_keeps_the_activity_without_icon', async () => {
		const account = await createTestAccount(harness);
		for (const id of [0, -1, 2 ** 32, 1.5, '1145360', null]) {
			expect(await validate(account.userId, [{type: 0, name: 'Hades', steam_app_id: id}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
		}
		expect(steamRequests()).toBe(0);
	});

	describe('icon_failure_keeps_the_activity', () => {
		it('when the service throws', async () => {
			const account = await createTestAccount(harness);
			vi.spyOn(service, 'resolveForValidation').mockRejectedValueOnce(new Error('icon store down'));
			expect(await validate(account.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
			vi.spyOn(service, 'resolveForValidation').mockImplementationOnce(() => {
				throw new Error('icon store down, synchronously');
			});
			expect(await validate(account.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
		});

		it('is logged without the user id', async () => {
			const account = await createTestAccount(harness);
			const validatorLogger = new RecordingLogger();
			const validator = new PresenceActivitiesValidator(getUserRepository(), service, validatorLogger);
			vi.spyOn(service, 'resolveForValidation').mockRejectedValueOnce(new Error('icon store down'));
			const userId = createUserID(BigInt(account.userId));
			expect(await validator.validate(userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
			expect(validatorLogger.entries).toHaveLength(1);
			// Spec 5.4: no log line pairs a user with an app.
			expect(serialiseLogEntry(validatorLogger.entries[0]!)).not.toContain(account.userId);
		});

		it('when Steam answers 5xx', async () => {
			const account = await createTestAccount(harness);
			unfurler.answerWith(() => jsonAnswer({}, 503));
			expect(await validate(account.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
			expect(unfurler.requests.length).toBeGreaterThan(0);
		});

		it('when Steam is slower than the budget', async () => {
			const account = await createTestAccount(harness);
			let answer: (() => void) | undefined;
			unfurler.answerWith(
				(request) =>
					new Promise((resolve) => {
						answer = () => resolve(steamAnswersIconFor(request));
					}),
			);
			const started = Date.now();
			expect(await validate(account.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
			const elapsed = Date.now() - started;
			expect(elapsed).toBeGreaterThanOrEqual(GAME_ICON_VALIDATION_BUDGET_MS - 50);
			expect(elapsed).toBeLessThan(GAME_ICON_VALIDATION_BUDGET_MS + 1_500);
			answer?.();
			await service.whenIdle();
			expect(await validate(account.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades', icon: {source: 'steam', hash, cover}},
			]);
		});
	});

	it('refused_name_still_clears', async () => {
		const account = await createTestAccount(harness);
		vi.spyOn(contentModerationService, 'scanText').mockImplementation(() => {
			throw new ContentBlockedError();
		});
		const resolve = vi.spyOn(service, 'resolveForValidation');
		const response = await validateRaw(account.userId, [{type: 0, name: 'Blocked', steam_app_id: HADES_APP_ID}]);
		expect(response.status).not.toBe(HTTP_STATUS.OK);
		expect(resolve).not.toHaveBeenCalled();
		expect(steamRequests()).toBe(0);
	});

	it('feature_0_for_user_strips_id_and_fetches_nothing', async () => {
		// Trait rules only raise a limit: off for everyone, on again for the trait `icons`.
		const onlyForTrait = (config: LimitConfigSnapshot): LimitConfigSnapshot => {
			const off = iconsOffForEveryone(config);
			return {
				traitDefinitions: [...new Set([...config.traitDefinitions, 'icons'])],
				rules: [...off.rules, {id: 'icons_on', filters: {traits: ['icons']}, limits: {feature_game_icons: 1}}],
			};
		};
		await withLimitRules(onlyForTrait, async () => {
			const off = await createTestAccount(harness);
			expect(await validate(off.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
			expect(steamRequests()).toBe(0);
			// A stored icon is not shown to them either.
			await getGameIconRepository().upsert(iconRow(BigInt(HADES_APP_ID), {hash}));
			expect(await validate(off.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades'},
			]);
			// Another user still gets icons, and a new game is still fetched for them.
			const on = await createTestAccount(harness);
			await setTraits(on, ['icons']);
			expect(await validate(on.userId, [{type: 0, name: 'Hades', steam_app_id: HADES_APP_ID}])).toEqual([
				{type: 0, name: 'Hades', icon: {source: 'steam', hash}},
			]);
			expect(await validate(on.userId, [{type: 0, name: 'Hades II', steam_app_id: 1145350}])).toEqual([
				{type: 0, name: 'Hades II', icon: {source: 'steam', hash, cover}},
			]);
			await service.whenIdle();
			expect(unfurler.requests).toHaveLength(1);
		});
	});

	it('feature_off_for_everyone_makes_zero_steam_requests', async () => {
		await withLimitRules(iconsOffForEveryone, async () => {
			const account = await createTestAccount(harness);
			for (let index = 0; index < 50; index++) {
				expect(
					await validate(account.userId, [{type: 0, name: `Game ${index}`, steam_app_id: 2_000_000 + index}]),
				).toEqual([{type: 0, name: `Game ${index}`}]);
			}
			// The service itself makes no request either: a validation that reached it, a worker refresh of a due
			// row, the sweep and the refresh pass.
			const due = iconRow(BigInt(HADES_APP_ID), {hash, next_check_at: new Date(Date.now() - 1000)});
			await getGameIconRepository().upsert(due);
			expect(await service.resolveForValidation(createUserID(BigInt(account.userId)), 3_000_000)).toBeNull();
			await service.refresh(HADES_APP_ID);
			await service.sweep();
			expect((await service.refreshDue()).refreshesQueued).toBe(0);
			await service.whenIdle();
			expect(steamRequests()).toBe(0);
			expect(worker.jobs).toHaveLength(0);
		});
	});

	it('validated_activity_has_no_steam_app_id', () => {
		expect(answers.length).toBeGreaterThan(0);
		for (const answer of answers) expect(answer).not.toContain('steam_app_id');
	});
});
