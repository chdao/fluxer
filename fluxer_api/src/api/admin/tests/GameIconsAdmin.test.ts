// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The game icon admin routes (spec 6.6): the list, the block and the unblock, all behind `asset:purge` and all
 * recorded.
 * Steam is `FakeSteam` throughout; nothing here opens a socket.
 */

import {createAdminWithAcls} from '@app/api/admin/tests/AdminTestUtils';
import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {Config} from '@app/api/Config';
import {encodeGameCover, encodeGameIcon} from '@app/api/game_icons/GameIconEncoder';
import {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import {GameIconBusyError, type GameIconService, gameIconStorageKey} from '@app/api/game_icons/GameIconService';
import {SteamIconFetcher} from '@app/api/game_icons/SteamIconFetcher';
import {
	FakeSteamMedia,
	FakeSteamUnfurler,
	HADES_APP_ID,
	isCoverUrl,
	metadataFor,
} from '@app/api/game_icons/tests/FakeSteam';
import {
	iconRow,
	RecordingDeletionQueue,
	RecordingLogger,
	steamAnswersIconFor,
	steamCoverBytes,
	steamIconBytes,
} from '@app/api/game_icons/tests/GameIconServiceKit';
import {getKVClient} from '@app/api/middleware/ServiceRegistry';
import {
	createGameIconService,
	getAdminRepository,
	getGameIconRepository,
	setInjectedGameIconService,
} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {RecordingWorkerService} from '@app/api/test/RecordingWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {GAME_ICON_OK_RECHECK_MS} from '@fluxer/constants/src/GameIconConstants';
import type {AdminGameIconListResponse, AdminGameIconRow} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const HADES = BigInt(HADES_APP_ID);
const HASH = '3f9c0a7d12e4b8a6';

interface RpcValidateActivitiesResponse {
	type: 'validate_activities';
	data: {activities: Array<{type: number; name: string; icon?: {source: string; hash: string}}>};
}

describe('game icon admin routes', () => {
	let harness: ApiTestHarness;
	let unfurler: FakeSteamUnfurler;
	let media: FakeSteamMedia;
	let deletions: RecordingDeletionQueue;
	let service: GameIconService;
	let admin: TestAccount;
	let now: number;
	let stored: string;
	let storedCover: string;
	const logger = new RecordingLogger();

	beforeAll(async () => {
		harness = await createApiTestHarness();
		stored = (await encodeGameIcon(await steamIconBytes())).hash;
		storedCover = (await encodeGameCover(steamCoverBytes())).hash;
	});

	beforeEach(async () => {
		await harness.reset();
		unfurler = new FakeSteamUnfurler((request) => steamAnswersIconFor(request));
		const image = await metadataFor(await steamIconBytes());
		const cover = await metadataFor(steamCoverBytes());
		media = new FakeSteamMedia((url) => (isCoverUrl(url) ? cover : image));
		deletions = new RecordingDeletionQueue();
		now = Date.now();
		service = createGameIconService(getKVClient(), {
			fetcher: new SteamIconFetcher(unfurler, media),
			worker: new RecordingWorkerService(),
			deletions,
			logger,
			clock: () => now,
		});
		setInjectedGameIconService(service);
		admin = await createAdminWithAcls(harness, [AdminACLs.ASSET_PURGE]);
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

	function list(account: TestAccount, query = '') {
		return createBuilder<AdminGameIconListResponse>(harness, account.token).get(`/admin/game-icons${query}`);
	}

	function block(account: TestAccount, appId: string | number) {
		return createBuilder<AdminGameIconRow>(harness, account.token).delete(`/admin/game-icons/steam/${appId}`);
	}

	function unblock(account: TestAccount, appId: string | number) {
		return createBuilder<{unblocked: boolean}>(harness, account.token).post(`/admin/game-icons/steam/${appId}/unblock`);
	}

	async function validate(userId: string, appId: number) {
		const result = await createBuilder<RpcValidateActivitiesResponse>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'validate_activities', user_id: userId, activities: [{type: 0, name: 'Hades', steam_app_id: appId}]})
			.expect(HTTP_STATUS.OK)
			.execute();
		return result.data.activities;
	}

	async function auditLogsSince(before: Set<bigint>) {
		return (await getAdminRepository().listAllAuditLogsPaginated(100000))
			.filter((log) => !before.has(log.logId))
			.map((log) => ({
				action: log.action,
				targetType: log.targetType,
				targetId: log.targetId.toString(),
				adminUserId: log.adminUserId.toString(),
				metadata: Object.fromEntries(log.metadata),
			}));
	}

	async function auditLogIds(): Promise<Set<bigint>> {
		return new Set((await getAdminRepository().listAllAuditLogsPaginated(100000)).map((log) => log.logId));
	}

	async function seedRows(): Promise<void> {
		const repository = getGameIconRepository();
		await repository.upsert(iconRow(10n, {hash: HASH}));
		await repository.upsert(iconRow(11n, {state: 'none', hash: null}));
		await repository.upsert(iconRow(12n, {state: 'failed', hash: null, failures: 2}));
		await repository.upsert(iconRow(13n, {state: 'blocked', hash: null, next_check_at: null}));
	}

	it('admin_list_needs_asset_purge', async () => {
		const other = await createAdminWithAcls(harness, [AdminACLs.COSMETICS_LIST, AdminACLs.USER_LOOKUP]);
		await list(other).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_ACL).execute();
		const notAdmin = await createTestAccount(harness);
		await list(notAdmin).expect(HTTP_STATUS.FORBIDDEN).execute();
		expect(await list(admin).expect(HTTP_STATUS.OK).execute()).toEqual([]);
	});

	it('admin_list_filters_by_state', async () => {
		await seedRows();
		const all = await list(admin).expect(HTTP_STATUS.OK).execute();
		expect(all.map((row) => [row.app_id, row.state])).toEqual([
			['10', 'ok'],
			['11', 'none'],
			['12', 'failed'],
			['13', 'blocked'],
		]);
		expect(all[0]).toEqual({
			source: 'steam',
			app_id: '10',
			state: 'ok',
			hash: HASH,
			cover: null,
			checked_at: expect.any(String),
			next_check_at: expect.any(String),
			failures: 0,
		});
		expect(new Date(all[0]!.checked_at!).toISOString()).toBe(all[0]!.checked_at);
		expect(all[3]).toMatchObject({hash: null, next_check_at: null});
		for (const state of ['ok', 'none', 'failed', 'blocked'] as const) {
			const rows = await list(admin, `?source=steam&state=${state}`).expect(HTTP_STATUS.OK).execute();
			expect(rows.map((row) => row.state)).toEqual([state]);
		}
		await list(admin, '?state=gone').expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		await list(admin, '?source=epic').expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		expect(steamRequests()).toBe(0);
	});

	it('admin_list_pages_by_app_id', async () => {
		const repository = getGameIconRepository();
		for (let app = 1; app <= 7; app++) {
			await repository.upsert(iconRow(BigInt(app * 10), app % 2 === 0 ? {state: 'none', hash: null} : {hash: HASH}));
		}
		const ids = async (query: string) =>
			(await list(admin, query).expect(HTTP_STATUS.OK).execute()).map((row) => row.app_id);
		expect(await ids('?limit=3')).toEqual(['10', '20', '30']);
		expect(await ids('?limit=3&after=30')).toEqual(['40', '50', '60']);
		expect(await ids('?limit=3&after=60')).toEqual(['70']);
		expect(await ids('?after=35')).toEqual(['40', '50', '60', '70']);
		expect(await ids('?after=70')).toEqual([]);
		// With a state, a page still has `limit` rows of that state when there are that many.
		expect(await ids('?state=none&limit=2')).toEqual(['20', '40']);
		expect(await ids('?state=none&limit=2&after=40')).toEqual(['60']);
		expect(await ids('?state=ok&limit=5000')).toEqual(['10', '30', '50', '70']);
		for (const bad of ['?limit=0', '?limit=5001', '?limit=1.5', '?limit=abc', '?after=0', '?after=abc', '?after=-1']) {
			await list(admin, bad).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		}
		expect(steamRequests()).toBe(0);
	});

	it('admin_list_reads_at_most_a_page_per_query_and_defaults_to_1000', async () => {
		const page = vi.spyOn(GameIconRepository.prototype, 'listPage');
		const whole = vi.spyOn(GameIconRepository.prototype, 'list');
		await list(admin).expect(HTTP_STATUS.OK).execute();
		expect(page).toHaveBeenCalledWith('steam', null, 1000);
		await list(admin, '?limit=5000&after=99').expect(HTTP_STATUS.OK).execute();
		expect(page).toHaveBeenLastCalledWith('steam', 99n, 5000);
		expect(whole).not.toHaveBeenCalled();
		page.mockRestore();
		whole.mockRestore();
	});

	it('admin_list_is_recorded_as_read', async () => {
		await seedRows();
		const before = await auditLogIds();
		await list(admin, '?state=failed').expect(HTTP_STATUS.OK).execute();
		expect(await auditLogsSince(before)).toEqual([
			{
				action: 'list_game_icons',
				targetType: 'game_icon',
				targetId: '0',
				adminUserId: admin.userId,
				metadata: {source: 'steam', state: 'failed', result_count: '1'},
			},
		]);
	});

	it('admin_block_needs_asset_purge', async () => {
		const other = await createAdminWithAcls(harness, [AdminACLs.COSMETICS_DELETE, AdminACLs.USER_LOOKUP]);
		await block(other, HADES_APP_ID).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_ACL).execute();
		const notAdmin = await createTestAccount(harness);
		await block(notAdmin, HADES_APP_ID).expect(HTTP_STATUS.FORBIDDEN).execute();
		expect(await getGameIconRepository().get('steam', HADES)).toBeNull();
	});

	it('admin_block_refuses_bad_ids', async () => {
		for (const appId of ['0', '4294967296', 'abc', '0x10', '1e3', '+5', '001145360']) {
			await block(admin, appId).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		}
		expect(await getGameIconRepository().list('steam')).toEqual([]);
	});

	it('admin_block_sets_blocked_and_queues_deletion', async () => {
		const player = await createTestAccount(harness);
		// The first validation answers the icon, and its cover too when that is written quickly.
		expect(await validate(player.userId, HADES_APP_ID)).toEqual([
			{type: 0, name: 'Hades', icon: {source: 'steam', hash: stored, cover: storedCover}},
		]);
		await service.whenIdle();
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({cover_hash: storedCover});
		const before = await auditLogIds();
		const answer = await block(admin, HADES_APP_ID).expect(HTTP_STATUS.OK).execute();
		expect(answer).toEqual({
			source: 'steam',
			app_id: String(HADES_APP_ID),
			state: 'blocked',
			hash: null,
			cover: null,
			checked_at: expect.any(String),
			next_check_at: null,
			failures: 0,
		});
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({state: 'blocked', hash: null});
		expect(deletions.queued).toEqual([
			{
				s3Key: gameIconStorageKey(stored),
				cdnUrl: `${Config.endpoints.media}/game-icons/steam/${stored}.webp`,
				reason: 'game_icon_blocked',
			},
			{
				s3Key: gameIconStorageKey(storedCover),
				cdnUrl: `${Config.endpoints.media}/game-icons/steam/${storedCover}.webp`,
				reason: 'game_icon_blocked',
			},
		]);
		expect(await auditLogsSince(before)).toEqual([
			{
				action: 'block_game_icon',
				targetType: 'game_icon',
				targetId: String(HADES_APP_ID),
				adminUserId: admin.userId,
				metadata: {source: 'steam', previous_hash: stored, previous_cover_hash: storedCover},
			},
		]);
	});

	it('after_block_validation_answers_no_icon_and_no_refetch', async () => {
		const player = await createTestAccount(harness);
		// The first validation answers the icon, and its cover too when that is written quickly.
		expect(await validate(player.userId, HADES_APP_ID)).toEqual([
			{type: 0, name: 'Hades', icon: {source: 'steam', hash: stored, cover: storedCover}},
		]);
		await service.whenIdle();
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({cover_hash: storedCover});
		await block(admin, HADES_APP_ID).expect(HTTP_STATUS.OK).execute();
		const requests = steamRequests();
		expect(await validate(player.userId, HADES_APP_ID)).toEqual([{type: 0, name: 'Hades'}]);
		// Long after the ok row's check time would have passed: still nothing, and still no request.
		now += 2 * GAME_ICON_OK_RECHECK_MS;
		expect(await validate(player.userId, HADES_APP_ID)).toEqual([{type: 0, name: 'Hades'}]);
		expect(await service.refresh(HADES_APP_ID)).toMatchObject({state: 'blocked'});
		await service.whenIdle();
		expect(steamRequests()).toBe(requests);
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({state: 'blocked'});
	});

	it('block_wins_over_a_running_refresh', async () => {
		// Steam answers slowly: the block arrives while the refresh holds the app's lock mid-fetch.
		let releaseLookup: () => void = () => {};
		const lookupHeld = new Promise<void>((resolve) => {
			releaseLookup = resolve;
		});
		unfurler.answerWith(async (request) => {
			await lookupHeld;
			return steamAnswersIconFor(request);
		});
		const order: Array<string> = [];
		const refresh = service.refresh(HADES_APP_ID).then((row) => {
			order.push('refresh');
			return row;
		});
		await vi.waitFor(() => expect(unfurler.requests).toHaveLength(1));
		const blocked = block(admin, HADES_APP_ID)
			.expect(HTTP_STATUS.OK)
			.execute()
			.then((row) => {
				order.push('block');
				return row;
			});
		// The block waits for the lock; let it poll a few times before Steam answers.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(order).toEqual([]);
		releaseLookup();
		await refresh;
		expect((await blocked).state).toBe('blocked');
		expect(order).toEqual(['refresh', 'block']);
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({state: 'blocked', hash: null});
		// The blob the refresh stored is queued: a blocked row serves nothing.
		expect(deletions.queued.map((item) => item.s3Key)).toEqual([
			gameIconStorageKey(stored),
			gameIconStorageKey(storedCover),
		]);
		const player = await createTestAccount(harness);
		const requests = steamRequests();
		expect(await validate(player.userId, HADES_APP_ID)).toEqual([{type: 0, name: 'Hades'}]);
		expect(steamRequests()).toBe(requests);
	});

	it('block_of_unknown_id_creates_blocked_row', async () => {
		await block(admin, 77).expect(HTTP_STATUS.OK).execute();
		expect(await getGameIconRepository().get('steam', 77n)).toMatchObject({state: 'blocked', hash: null});
		expect(deletions.queued).toEqual([]);
		const player = await createTestAccount(harness);
		expect(await validate(player.userId, 77)).toEqual([{type: 0, name: 'Hades'}]);
		await service.whenIdle();
		expect(steamRequests()).toBe(0);
	});

	it('block_busy_answers_503_with_a_retry_hint', async () => {
		vi.spyOn(service, 'block').mockRejectedValueOnce(new GameIconBusyError());
		const before = await auditLogIds();
		const {response, json} = await block(admin, HADES_APP_ID)
			.expect(HTTP_STATUS.SERVICE_UNAVAILABLE, APIErrorCodes.SERVICE_UNAVAILABLE)
			.executeWithResponse();
		expect(response.headers.get('Retry-After')).toBe('5');
		expect((json as unknown as {retry_after: number}).retry_after).toBe(5);
		expect(await auditLogsSince(before)).toEqual([]);
	});

	it('admin_unblock_needs_asset_purge', async () => {
		await getGameIconRepository().upsert(iconRow(HADES, {state: 'blocked', hash: null, next_check_at: null}));
		const other = await createAdminWithAcls(harness, [AdminACLs.COSMETICS_DELETE, AdminACLs.USER_LOOKUP]);
		await unblock(other, HADES_APP_ID).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_ACL).execute();
		const notAdmin = await createTestAccount(harness);
		await unblock(notAdmin, HADES_APP_ID).expect(HTTP_STATUS.FORBIDDEN).execute();
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({state: 'blocked'});
	});

	it('admin_unblock_refuses_bad_ids', async () => {
		for (const appId of ['0', '4294967296', 'abc', '0x10', '1e3', '+5', '001145360']) {
			await unblock(admin, appId).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		}
	});

	it('admin_unblock_lifts_a_block_and_is_recorded', async () => {
		await block(admin, HADES_APP_ID).expect(HTTP_STATUS.OK).execute();
		const before = await auditLogIds();
		expect(await unblock(admin, HADES_APP_ID).expect(HTTP_STATUS.OK).execute()).toEqual({unblocked: true});
		expect(await getGameIconRepository().get('steam', HADES)).toBeNull();
		expect(await auditLogsSince(before)).toEqual([
			{
				action: 'unblock_game_icon',
				targetType: 'game_icon',
				targetId: String(HADES_APP_ID),
				adminUserId: admin.userId,
				metadata: {source: 'steam', unblocked: 'true'},
			},
		]);
		// The app is new again: the next validation asks Steam and carries the icon.
		const player = await createTestAccount(harness);
		// The first validation answers the icon, and its cover too when that is written quickly.
		expect(await validate(player.userId, HADES_APP_ID)).toEqual([
			{type: 0, name: 'Hades', icon: {source: 'steam', hash: stored, cover: storedCover}},
		]);
		await service.whenIdle();
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({cover_hash: storedCover});
	});

	it('admin_unblock_of_a_row_not_blocked_changes_nothing', async () => {
		await getGameIconRepository().upsert(iconRow(HADES, {hash: HASH}));
		const before = await auditLogIds();
		expect(await unblock(admin, HADES_APP_ID).expect(HTTP_STATUS.OK).execute()).toEqual({unblocked: false});
		expect(await unblock(admin, 77).expect(HTTP_STATUS.OK).execute()).toEqual({unblocked: false});
		expect(await getGameIconRepository().get('steam', HADES)).toMatchObject({state: 'ok', hash: HASH});
		expect(await getGameIconRepository().get('steam', 77n)).toBeNull();
		expect((await auditLogsSince(before)).map((log) => [log.targetId, log.metadata])).toEqual([
			[String(HADES_APP_ID), {source: 'steam', unblocked: 'false'}],
			['77', {source: 'steam', unblocked: 'false'}],
		]);
		expect(steamRequests()).toBe(0);
	});

	it('unblock_busy_answers_503_with_a_retry_hint', async () => {
		vi.spyOn(service, 'unblock').mockRejectedValueOnce(new GameIconBusyError());
		const before = await auditLogIds();
		const {response, json} = await unblock(admin, HADES_APP_ID)
			.expect(HTTP_STATUS.SERVICE_UNAVAILABLE, APIErrorCodes.SERVICE_UNAVAILABLE)
			.executeWithResponse();
		expect(response.headers.get('Retry-After')).toBe('5');
		expect((json as unknown as {retry_after: number}).retry_after).toBe(5);
		expect(await auditLogsSince(before)).toEqual([]);
	});
});
