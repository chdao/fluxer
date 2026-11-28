// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Test-only wiring of a `GameIconService` over fakes: `FakeSteam` for Steam, the mock KV, `MockStorageService`,
 * a recording worker, deletion queue and logger. Nothing here opens a socket.
 */

import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import {GameIconBudget} from '@app/api/game_icons/GameIconBudget';
import {GameIconLru} from '@app/api/game_icons/GameIconLru';
import {GameIconRepository} from '@app/api/game_icons/GameIconRepository';
import {GameIconService, type GameIconServiceDeps} from '@app/api/game_icons/GameIconService';
import {SteamIconFetcher} from '@app/api/game_icons/SteamIconFetcher';
import {
	FakeSteamMedia,
	FakeSteamUnfurler,
	HADES_COMMUNITY_ICON,
	jsonAnswer,
	loadSteamFixture,
	metadataFor,
	testImage,
} from '@app/api/game_icons/tests/FakeSteam';
import type {IAssetDeletionQueue, QueuedAssetDeletion} from '@app/api/infrastructure/IAssetDeletionQueue';
import type {ExternalFetchRequest, ExternalFetchResponse} from '@app/api/infrastructure/IUnfurlerService';
import {MockStorageService} from '@app/api/test/mocks/MockStorageService';
import {RecordingWorkerService} from '@app/api/test/RecordingWorkerService';
import type {LoggerInterface} from '@fluxer/logger/src/LoggerInterface';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';
import {MockKVProvider} from '@pkgs/kv_client/src/testing/MockKVProvider';

export interface LogEntry {
	level: string;
	fields: unknown;
	message: string | undefined;
}

/** Every entry any service of one test file logged, serialisable for the privacy check. */
export class RecordingLogger implements LoggerInterface {
	readonly entries: Array<LogEntry> = [];

	private record(level: string, fieldsOrMessage: object | string, message?: string): void {
		if (typeof fieldsOrMessage === 'string') this.entries.push({level, fields: null, message: fieldsOrMessage});
		else this.entries.push({level, fields: fieldsOrMessage, message});
	}

	trace = (fields: object | string, message?: string) => this.record('trace', fields, message);
	debug = (fields: object | string, message?: string) => this.record('debug', fields, message);
	info = (fields: object | string, message?: string) => this.record('info', fields, message);
	warn = (fields: object | string, message?: string) => this.record('warn', fields, message);
	error = (fields: object | string, message?: string) => this.record('error', fields, message);
	fatal = (fields: object | string, message?: string) => this.record('fatal', fields, message);

	child(): this {
		return this;
	}
}

/** One entry as text, bigints included, so a test can search it for an id. */
export function serialiseLogEntry(entry: LogEntry): string {
	return JSON.stringify(entry, (_key, value: unknown) => {
		if (typeof value === 'bigint') return value.toString();
		if (value instanceof Error) return {name: value.name, message: value.message, stack: value.stack};
		return value;
	});
}

export class RecordingDeletionQueue implements IAssetDeletionQueue {
	readonly queued: Array<Omit<QueuedAssetDeletion, 'queuedAt' | 'retryCount'>> = [];
	readonly purged: Array<string> = [];

	async queueDeletion(item: Omit<QueuedAssetDeletion, 'queuedAt' | 'retryCount'>): Promise<void> {
		this.queued.push(item);
	}

	async queueCdnPurge(cdnUrl: string): Promise<void> {
		this.purged.push(cdnUrl);
	}

	async getBatch(): Promise<Array<QueuedAssetDeletion>> {
		return [];
	}

	async requeueItem(): Promise<void> {}

	async getQueueSize(): Promise<number> {
		return this.queued.length;
	}

	async clear(): Promise<void> {
		this.queued.length = 0;
	}
}

/** The app id a GetItems request asks for, read back from its `input_json`. */
export function requestedAppId(request: ExternalFetchRequest): number {
	const input = JSON.parse(new URL(request.url).searchParams.get('input_json') ?? '{}') as {
		ids: Array<{appid: number}>;
	};
	return input.ids[0]!.appid;
}

/** The Hades fixture answered for whatever app id was asked, with `item` changes applied. */
export function steamAnswersIconFor(
	request: ExternalFetchRequest,
	item: Record<string, unknown> = {},
): ExternalFetchResponse {
	const answer = loadSteamFixture('steam_getitems_1145360.json');
	const stored = answer.response.store_items[0]!;
	const appId = requestedAppId(request);
	answer.response.store_items[0] = {...stored, id: appId, appid: appId, ...item};
	return jsonAnswer(answer);
}

/** The fixture with a different `community_icon`, as after a store page change. */
export function withCommunityIcon(icon: string): Record<string, unknown> {
	const stored = loadSteamFixture('steam_getitems_1145360.json').response.store_items[0]!;
	return {assets: {...(stored.assets as Record<string, unknown>), community_icon: icon}};
}

export interface ServiceKit {
	service: GameIconService;
	unfurler: FakeSteamUnfurler;
	media: FakeSteamMedia;
	storage: MockStorageService;
	worker: RecordingWorkerService;
	deletions: RecordingDeletionQueue;
	repository: GameIconRepository;
	lru: GameIconLru;
	kv: IKVProvider;
	budget: GameIconBudget;
	fetcher: SteamIconFetcher;
	/** Lookups plus image requests: every request that would have reached Steam. */
	steamRequests(): number;
}

export interface KitOptions {
	logger: LoggerInterface;
	/** Shared with another kit, to stand for a second API process over the same KV and table. */
	kv?: IKVProvider;
	fetchingAllowed?: () => boolean;
	encode?: GameIconServiceDeps['encode'];
}

/** A 32 px JPEG, as Steam's community icons are. */
export async function steamIconBytes(): Promise<Buffer> {
	return testImage(32, 32, 'jpeg');
}

export async function createServiceKit(options: KitOptions): Promise<ServiceKit> {
	const kv = options.kv ?? new MockKVProvider();
	const clock = () => Date.now();
	const unfurler = new FakeSteamUnfurler((request) => steamAnswersIconFor(request));
	const image = await metadataFor(await steamIconBytes());
	const media = new FakeSteamMedia(() => image);
	const storage = new MockStorageService();
	const worker = new RecordingWorkerService();
	const deletions = new RecordingDeletionQueue();
	const repository = new GameIconRepository();
	const lru = new GameIconLru(clock);
	const budget = new GameIconBudget(kv, clock);
	const fetcher = new SteamIconFetcher(unfurler, media);
	const service = new GameIconService({
		repository,
		lru,
		fetcher,
		storage,
		kv,
		budget,
		worker,
		deletions,
		clock,
		logger: options.logger,
		fetchingAllowed: options.fetchingAllowed,
		encode: options.encode,
	});
	return {
		service,
		unfurler,
		media,
		storage,
		worker,
		deletions,
		repository,
		lru,
		kv,
		budget,
		fetcher,
		steamRequests: () => unfurler.requests.length + media.externalRequests.length,
	};
}

export function iconRow(appId: bigint, overrides: Partial<GameIconRow> = {}): GameIconRow {
	return {
		source: 'steam',
		app_id: appId,
		state: 'ok',
		hash: '3f9c0a7d12e4b8a6',
		steam_icon: HADES_COMMUNITY_ICON,
		checked_at: new Date(Date.now()),
		next_check_at: new Date(Date.now() + 1000),
		failures: 0,
		retired_hash: null,
		retired_at: null,
		...overrides,
	};
}
