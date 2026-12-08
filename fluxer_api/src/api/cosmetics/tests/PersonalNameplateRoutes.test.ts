// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {CLEAR_NAMEPLATE_WEARERS_TASK} from '@app/api/cosmetics/CosmeticsCleanup';
import {NameplateImageService} from '@app/api/cosmetics/NameplateImageService';
import {NameplateRepository} from '@app/api/cosmetics/NameplateRepository';
import {clearPersonalNameplateCacheForTesting, getPersonalById} from '@app/api/cosmetics/PersonalNameplateCache';
import {PersonalNameplateRepository} from '@app/api/cosmetics/PersonalNameplateRepository';
import {
	PERSONAL_JOBS_KEY,
	PERSONAL_RETIRED_KEY,
	PERSONAL_SETTLE_KEY,
	PersonalRetirement,
} from '@app/api/cosmetics/PersonalRetirement';
import {PersonalLogAudit} from '@app/api/cosmetics/tests/PersonalLogAudit';
import type {UserNameplateRow} from '@app/api/database/types/CosmeticsTypes';
import {createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import {ensureSessionStarted} from '@app/api/message/tests/MessageTestUtils';
import {bannedAvatarHashCache} from '@app/api/middleware/BannedAvatarHashCache';
import {setInjectedWorkerService} from '@app/api/middleware/ServiceRegistry';
import {getPersonalNameplateService} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {setLimitOverride} from '@app/api/test/LimitTestUtils';
import {NoopWorkerService} from '@app/api/test/NoopWorkerService';
import {RecordingWorkerService} from '@app/api/test/RecordingWorkerService';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {TestMediaService} from '@app/api/test/TestMediaService';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {
	NAMEPLATE_HEIGHT,
	NAMEPLATE_UPLOAD_MAX_SIZE,
	NAMEPLATE_WIDTH,
	PERSONAL_JOB_RETRY_MS,
	PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
	PERSONAL_NAMEPLATE_SETTLE_MS,
} from '@fluxer/constants/src/CosmeticsConstants';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import type {
	NameplateResponse,
	PersonalNameplateListResponse,
	PersonalNameplateResponse,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';
import sharp from 'sharp';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

const ENABLE_RATE_LIMITS = 'x-fluxer-test-enable-rate-limits';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const OPENAPI_DOCUMENT = path.resolve(THIS_DIR, '../../openapi/openapi.json');
const STORAGE_KEY = /^nameplates\/(\d+)\/([0-9a-f]{8})$/;

type Rgb = readonly [number, number, number];

function dataUri(bytes: Buffer, mime: string): string {
	return `data:${mime};base64,${bytes.toString('base64')}`;
}

async function stillPng(colour: Rgb, width = NAMEPLATE_WIDTH, height = NAMEPLATE_HEIGHT): Promise<Buffer> {
	return sharp({create: {width, height, channels: 3, background: {r: colour[0], g: colour[1], b: colour[2]}}})
		.png()
		.toBuffer();
}

async function still(colour: Rgb): Promise<string> {
	return dataUri(await stillPng(colour), 'image/png');
}

/** Frames of `width`×`height`, each a different shade (or noise), stacked for sharp's `pageHeight`. */
function framesRaw(width: number, height: number, frames: number, noise = false): Buffer {
	if (noise) return crypto.randomBytes(width * height * frames * 3);
	const raw = Buffer.alloc(width * height * frames * 3);
	for (let f = 0; f < frames; f++) {
		const shade = (f * 37) % 256;
		for (let i = 0; i < width * height; i++) {
			const o = (f * width * height + i) * 3;
			raw[o] = shade;
			raw[o + 1] = 120;
			raw[o + 2] = 255 - shade;
		}
	}
	return raw;
}

async function animatedGif(frames: number, delayMs: number): Promise<Buffer> {
	return sharp(framesRaw(NAMEPLATE_WIDTH, NAMEPLATE_HEIGHT, frames), {
		raw: {width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT * frames, channels: 3, pageHeight: NAMEPLATE_HEIGHT},
	})
		.gif({delay: Array(frames).fill(delayMs), loop: 0})
		.toBuffer();
}

/**
 * Noise frames (50 ms each): under the 8 MiB upload limit as sent (sent at quality 50, about 3.8 MiB for 100
 * frames), over the 5 MiB stored limit once converted at the banner quality (about 6 MiB).
 */
async function noiseWebp(frames: number): Promise<Buffer> {
	return sharp(framesRaw(NAMEPLATE_WIDTH, NAMEPLATE_HEIGHT, frames, true), {
		raw: {width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT * frames, channels: 3, pageHeight: NAMEPLATE_HEIGHT},
	})
		.webp({delay: Array(frames).fill(50), loop: 0, quality: 50})
		.toBuffer();
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(zlib.crc32(body) >>> 0);
	return Buffer.concat([length, body, crc]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function u32(...values: Array<number>): Buffer {
	const out = Buffer.alloc(values.length * 4);
	values.forEach((value, i) => out.writeUInt32BE(value, i * 4));
	return out;
}

/** A PNG of a few hundred bytes whose header declares `width`×`height` RGB pixels. */
function bombPng(width: number, height: number): Buffer {
	const header = Buffer.concat([u32(width, height), Buffer.from([8, 2, 0, 0, 0])]);
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk('IHDR', header),
		pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(256))),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

/** A real two-frame animated PNG (sharp cannot write one). */
function animatedPng(): Buffer {
	const width = NAMEPLATE_WIDTH;
	const height = NAMEPLATE_HEIGHT;
	const raw = framesRaw(width, height, 2);
	const frameData = (f: number): Buffer => {
		const rows: Array<Buffer> = [];
		for (let y = 0; y < height; y++) {
			const start = (f * width * height + y * width) * 3;
			rows.push(Buffer.from([0]), raw.subarray(start, start + width * 3));
		}
		return zlib.deflateSync(Buffer.concat(rows));
	};
	const delay = Buffer.alloc(4);
	delay.writeUInt16BE(100, 0);
	delay.writeUInt16BE(1000, 2);
	const control = (sequence: number) =>
		pngChunk('fcTL', Buffer.concat([u32(sequence, width, height, 0, 0), delay, Buffer.from([0, 0])]));
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk('IHDR', Buffer.concat([u32(width, height), Buffer.from([8, 2, 0, 0, 0])])),
		pngChunk('acTL', u32(2, 0)),
		control(0),
		pngChunk('IDAT', frameData(0)),
		control(1),
		pngChunk('fdAT', Buffer.concat([u32(2), frameData(1)])),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

const RED: Rgb = [220, 30, 30];
const GREEN: Rgb = [30, 200, 60];
const BLUE: Rgb = [30, 60, 220];
const YELLOW: Rgb = [230, 210, 20];

describe('Personal banner routes', () => {
	// Lesson b over this file: no log line pairs a user with a personal banner (checked by the last test).
	const logs = new PersonalLogAudit();
	let harness: ApiTestHarness;
	let worker: RecordingWorkerService;
	let user: TestAccount;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		logs.install();
		await harness.reset();
		clearPersonalNameplateCacheForTesting();
		worker = new RecordingWorkerService();
		setInjectedWorkerService(worker);
		user = await account();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		bannedAvatarHashCache.resetForTesting();
	});

	afterAll(async () => {
		setInjectedWorkerService(new NoopWorkerService());
		await harness?.shutdown();
	});

	async function account(): Promise<TestAccount> {
		const created = await createTestAccount(harness);
		await ensureSessionStarted(harness, created.token);
		return created;
	}

	async function setTraits(target: TestAccount, traits: Array<string>): Promise<void> {
		const admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
		]);
		await createBuilder(harness, admin.token)
			.put(`/admin/users/${target.userId}/traits`)
			.body({traits})
			.expect(HTTP_STATUS.OK)
			.execute();
	}

	function upload(image: string, token = user.token) {
		return createBuilder<PersonalNameplateResponse>(harness, token).post('/users/@me/nameplates').body({image});
	}

	function replace(slot: number | string, image: string, token = user.token) {
		return createBuilder<PersonalNameplateResponse>(harness, token).put(`/users/@me/nameplates/${slot}`).body({image});
	}

	function remove(slot: number | string, token = user.token) {
		return createBuilder(harness, token).delete(`/users/@me/nameplates/${slot}`);
	}

	function list(token = user.token) {
		return createBuilder<PersonalNameplateListResponse>(harness, token).get('/users/@me/nameplates');
	}

	async function sortedSet(key: string): Promise<Array<string>> {
		return harness.kvProvider.zrangebyscore(key, '-inf', '+inf');
	}

	/** The members of the sorted set due between `from` and `to` (its scores are due times). */
	async function dueBetween(key: string, from: number, to: number): Promise<Array<string>> {
		return harness.kvProvider.zrangebyscore(key, from, to);
	}

	function keyOf(banner: {id: string; asset: string}): string {
		return `nameplates/${banner.id}/${banner.asset.replace(/^a_/, '')}`;
	}

	async function slotRow(slot: number, target = user): Promise<UserNameplateRow | null> {
		return new PersonalNameplateRepository().getSlot(createUserID(BigInt(target.userId)), slot);
	}

	/** The state a finished deletion job (Task 9) leaves: the slot empty, its id kept. */
	async function emptySlot(slot: number, target = user): Promise<void> {
		const row = await slotRow(slot, target);
		await new PersonalNameplateRepository().upsertSlot({...row!, state: 'empty', hash: null});
	}

	function personalJobs() {
		return worker.byTask(CLEAR_NAMEPLATE_WEARERS_TASK);
	}

	test('upload_still_and_animated', async () => {
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 2});
		const scan = vi.spyOn(contentModerationService, 'scanFileBuffer');
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(banner).toEqual({
			id: expect.any(String),
			asset: expect.any(String),
			animated: false,
			slot: 0,
			worn_in_count: 0,
		});
		expect(banner.asset).toMatch(/^[0-9a-f]{8}$/);
		const stored = await harness.storageService.readObject(Config.s3.buckets.cdn, keyOf(banner));
		const meta = await sharp(Buffer.from(stored)).metadata();
		expect(meta).toMatchObject({format: 'webp', width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT});
		// The moderation logs name the uploader on the personal surface.
		expect(scan).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({surface: 'personal_nameplate', userId: BigInt(user.userId)}),
		);

		const gif = await animatedGif(4, 100);
		const animated = await upload(dataUri(gif, 'image/gif')).expect(HTTP_STATUS.OK).execute();
		expect(animated).toMatchObject({animated: true, slot: 1, worn_in_count: 0});
		expect(animated.asset).toMatch(/^a_[0-9a-f]{8}$/);
		expect(animated.id).not.toBe(banner.id);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, keyOf(animated))).toBe(true);
		expect(keyOf(animated)).toMatch(STORAGE_KEY);

		// The by-id row is personal: its scope, its owner and its slot.
		const byId = await new NameplateRepository().getById(BigInt(animated.id));
		expect(byId).toMatchObject({guild_id: 1n, owner_id: BigInt(user.userId), slot: 1, hash: animated.asset});
		expect(byId!.available).toBe(true);
		await restore();
	});

	test('every_refusal_of_the_banner_pipeline_applies', async () => {
		const owner = await account();
		const guild = await createGuild(harness, owner.token, 'Comparison Guild');
		const banned = await stillPng(YELLOW);
		const sources: Array<[name: string, image: string, before?: () => void]> = [
			['too small', dataUri(await stillPng(RED, 200, 40), 'image/png')],
			['too many pixels', dataUri(bombPng(16_000, 16_000), 'image/png')],
			['animated APNG', dataUri(animatedPng(), 'image/png')],
			['too long', dataUri(await animatedGif(151, 50), 'image/gif')],
			['too large after conversion', dataUri(await noiseWebp(100), 'image/webp')],
			[
				'banned hash',
				dataUri(banned, 'image/png'),
				() => bannedAvatarHashCache.add(crypto.createHash('md5').update(banned).digest('hex').slice(0, 8)),
			],
		];
		const refusal = async (request: ReturnType<typeof createBuilder>) => {
			const {response, json} = await request.executeRaw();
			return {status: response.status, body: json};
		};
		for (const [name, image, before] of sources) {
			before?.();
			const community = await refusal(
				createBuilder(harness, owner.token).post(`/guilds/${guild.id}/nameplates`).body({name: 'Compare', image}),
			);
			const personal = await refusal(createBuilder(harness, owner.token).post('/users/@me/nameplates').body({image}));
			expect(community.status, name).toBeGreaterThanOrEqual(400);
			expect(personal, name).toEqual(community);
		}

		// Not a refusal any more: a banner the classifier would flag is accepted on both surfaces, as upstream
		// #4284 accepts avatars and guild images (Charles, 2026-12-08).
		const getMetadata = TestMediaService.prototype.getMetadata;
		vi.spyOn(TestMediaService.prototype, 'getMetadata').mockImplementation(async function (
			this: TestMediaService,
			request,
		) {
			const metadata = await getMetadata.call(this, request);
			return metadata ? {...metadata, nsfw: true, nsfw_probability: 0.99} : metadata;
		});
		const image = await still(GREEN);
		const community = await refusal(
			createBuilder(harness, owner.token).post(`/guilds/${guild.id}/nameplates`).body({name: 'Compare', image}),
		);
		const personal = await refusal(createBuilder(harness, owner.token).post('/users/@me/nameplates').body({image}));
		expect(community.status).toBe(HTTP_STATUS.OK);
		expect(personal.status).toBe(HTTP_STATUS.OK);
		expect((await list(owner.token).expect(HTTP_STATUS.OK).execute()).nameplates).toHaveLength(1);
	});

	test('upload_size_follows_nameplate_upload_max_size_for_the_user', async () => {
		const noise = await sharp(crypto.randomBytes(NAMEPLATE_WIDTH * NAMEPLATE_HEIGHT * 3), {
			raw: {width: NAMEPLATE_WIDTH, height: NAMEPLATE_HEIGHT, channels: 3},
		})
			.png()
			.toBuffer();
		const small = Math.floor(noise.length / 2);
		const restore = await setLimitOverride(harness, {nameplate_upload_max_size: small});
		await upload(dataUri(noise, 'image/png'))
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
		expect((await list().expect(HTTP_STATUS.OK).execute()).limits.upload_max_bytes).toBe(small);

		// A rule for this user's trait raises it for them (rules with filters only ever raise a value).
		const raise = await setLimitOverride(
			harness,
			{nameplate_upload_max_size: NAMEPLATE_UPLOAD_MAX_SIZE},
			{
				traits: ['big_uploads'],
			},
		);
		await setTraits(user, ['big_uploads']);
		await upload(dataUri(noise, 'image/png')).expect(HTTP_STATUS.OK).execute();
		expect((await list().expect(HTTP_STATUS.OK).execute()).limits.upload_max_bytes).toBe(NAMEPLATE_UPLOAD_MAX_SIZE);
		await raise();
		await restore();
	});

	test('an_8_mib_upload_passes_every_size_cap_and_one_byte_more_is_refused', async () => {
		expect(NAMEPLATE_UPLOAD_MAX_SIZE).toBe(8 * 1024 * 1024);
		// A real PNG padded to exactly the limit with a trailing chunk the decoder skips: about 10.7 MiB of JSON.
		const base = await stillPng(RED);
		const iend = base.subarray(base.length - 12);
		const pad = (bytes: number) => {
			const data = Buffer.alloc(bytes - base.length - 12);
			return Buffer.concat([base.subarray(0, base.length - 12), pngChunk('zzZz', data), iend]);
		};
		const over = pad(NAMEPLATE_UPLOAD_MAX_SIZE + 1);
		const {response, json} = await upload(dataUri(over, 'image/png')).executeRaw();
		// Refused as too large by the validation, not cut off by a body limit (which would be 413).
		expect(response.status).toBe(HTTP_STATUS.BAD_REQUEST);
		expect(JSON.stringify(json)).toContain('IMAGE_SIZE_EXCEEDS_LIMIT');

		const exact = pad(NAMEPLATE_UPLOAD_MAX_SIZE);
		expect(exact.length).toBe(NAMEPLATE_UPLOAD_MAX_SIZE);
		const banner = await upload(dataUri(exact, 'image/png')).expect(HTTP_STATUS.OK).execute();
		expect(banner.asset).toMatch(/^[0-9a-f]{8}$/);
	});

	test('feature_member_cosmetics_off_refuses_upload_and_replace_but_not_delete', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const restore = await setLimitOverride(harness, {feature_member_cosmetics: 0});
		await upload(await still(BLUE))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await remove(banner.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		await restore();
	});

	test('limit_zero_refuses_upload_and_replace_but_not_delete', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 0});
		const putObject = vi.spyOn(harness.storageService, 'uploadObject');
		await upload(await still(BLUE))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		expect(putObject).not.toHaveBeenCalled();
		const listed = await list().expect(HTTP_STATUS.OK).execute();
		expect(listed.limits.max_personal_nameplates).toBe(0);
		// The banner stays listed so its owner can take it down.
		expect(listed.nameplates.map((entry) => entry.id)).toEqual([banner.id]);
		await remove(banner.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		await restore();
	});

	test('replace_of_a_slot_beyond_the_limit_is_missing_permissions', async () => {
		const raised = await setLimitOverride(harness, {max_personal_nameplates: 2});
		await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const second = await upload(await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		await raised();
		// Back at the default 1: slot 1 is kept (and listed, so it can be deleted) but is not shown or replaced.
		await replace(second.slot, await still(GREEN))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await replace(0, await still(GREEN))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect((await list().expect(HTTP_STATUS.OK).execute()).nameplates.map((entry) => entry.slot)).toEqual([0, 1]);
		await upload(await still(YELLOW))
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.MAX_PERSONAL_NAMEPLATES)
			.execute();
		await remove(second.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
	});

	test('full_slots_answer_max_personal_nameplates', async () => {
		await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		await upload(await still(BLUE))
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.MAX_PERSONAL_NAMEPLATES)
			.execute();

		const restore = await setLimitOverride(harness, {max_personal_nameplates: 2});
		const second = await upload(await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(second.slot).toBe(1);
		await upload(await still(GREEN))
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.MAX_PERSONAL_NAMEPLATES)
			.execute();
		expect((await list().expect(HTTP_STATUS.OK).execute()).nameplates).toHaveLength(2);
		await restore();
	});

	test('upload_reuses_the_lowest_empty_slot_and_its_id', async () => {
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 3});
		const banners: Array<PersonalNameplateResponse> = [];
		for (const colour of [RED, GREEN, BLUE]) {
			banners.push(
				await upload(await still(colour))
					.expect(HTTP_STATUS.OK)
					.execute(),
			);
		}
		expect(banners.map((banner) => banner.slot)).toEqual([0, 1, 2]);
		expect(new Set(banners.map((banner) => banner.id)).size).toBe(3);

		await emptySlot(2);
		await emptySlot(1);
		const reused = await upload(await still(YELLOW))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(reused).toMatchObject({id: banners[1]!.id, slot: 1, worn_in_count: 0});
		expect(reused.asset).not.toBe(banners[1]!.asset);
		expect(await slotRow(1)).toMatchObject({state: 'active', hash: reused.asset});
		const byId = await new NameplateRepository().getById(BigInt(reused.id));
		expect(byId).toMatchObject({hash: reused.asset, available: true, slot: 1});
		// Resolve sees the new picture at once in this process.
		expect((await getPersonalById(BigInt(reused.id)))?.hash).toBe(reused.asset);

		const next = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(next).toMatchObject({id: banners[2]!.id, slot: 2});
		await restore();
	});

	test('deleting_slot_answers_503_retry_after_5', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		await remove(banner.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		const {response, json} = await upload(await still(BLUE)).executeRaw();
		expect(response.status).toBe(HTTP_STATUS.SERVICE_UNAVAILABLE);
		expect((json as unknown as {code: string}).code).toBe(APIErrorCodes.SERVICE_UNAVAILABLE);
		expect(response.headers.get('Retry-After')).toBe('5');
		// Once the deletion job has emptied it, the slot and its id are reused.
		await emptySlot(banner.slot);
		const reused = await upload(await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(reused).toMatchObject({id: banner.id, slot: banner.slot});

		// Above 1, a slot being deleted is skipped for a higher free one (a new slot, a new id); 503 only when no
		// slot below the limit is free.
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 2});
		await remove(reused.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		const higher = await upload(await still(GREEN))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(higher.slot).toBe(1);
		expect(higher.id).not.toBe(banner.id);
		await remove(higher.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		const both = await upload(await still(YELLOW)).executeRaw();
		expect(both.response.status).toBe(HTTP_STATUS.SERVICE_UNAVAILABLE);
		expect(both.response.headers.get('Retry-After')).toBe('5');
		await restore();
	});

	test('racing_uploads_fill_one_slot_and_store_nothing_for_the_loser', async () => {
		const putObject = vi.spyOn(harness.storageService, 'uploadObject');
		const images = await Promise.all([still(RED), still(BLUE)]);
		const results = await Promise.all(images.map((image) => upload(image).executeRaw()));
		const statuses = results.map(({response}) => response.status).sort();
		expect(statuses).toEqual([HTTP_STATUS.OK, HTTP_STATUS.BAD_REQUEST]);
		const refused = results.find(({response}) => response.status === HTTP_STATUS.BAD_REQUEST)!;
		expect((refused.json as unknown as {code: string}).code).toBe(APIErrorCodes.MAX_PERSONAL_NAMEPLATES);
		const stored = putObject.mock.calls.filter(([request]) => request.key.startsWith('nameplates/'));
		expect(stored).toHaveLength(1);
		const slots = await new PersonalNameplateRepository().listSlots(createUserID(BigInt(user.userId)));
		expect(slots).toHaveLength(1);
		expect(slots[0]).toMatchObject({slot: 0, state: 'active'});
		expect(stored[0]![0].key).toBe(keyOf({id: slots[0]!.nameplate_id.toString(), asset: slots[0]!.hash!}));
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([]);
	});

	test('storage_upload_that_throws_retires_its_key', async () => {
		// A PUT that wrote the object and then timed out: the key is retired, so it cannot stay forever.
		const uploadObject = harness.storageService.uploadObject.bind(harness.storageService);
		vi.spyOn(harness.storageService, 'uploadObject').mockImplementationOnce(async (request) => {
			await uploadObject(request);
			throw new Error('timed out');
		});
		await upload(await still(RED))
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		const retired = await sortedSet(PERSONAL_RETIRED_KEY);
		expect(retired).toHaveLength(1);
		expect(retired[0]).toMatch(STORAGE_KEY);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, retired[0]!)).toBe(true);
		expect((await list().expect(HTTP_STATUS.OK).execute()).nameplates).toEqual([]);
	});

	test('failed_by_id_write_on_replace_retires_both_pictures', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		// The slot row is written, the by-id row is not: they now name different pictures. Both are retired (the
		// cron's re-check keeps whichever a row still names), so neither can be left behind unretired.
		vi.spyOn(NameplateRepository.prototype, 'setPersonalById').mockRejectedValueOnce(new Error('db down'));
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		const row = await slotRow(banner.slot);
		expect(row!.hash).not.toBe(banner.asset);
		const retired = await sortedSet(PERSONAL_RETIRED_KEY);
		expect(retired.sort()).toEqual([keyOf(banner), keyOf({id: banner.id, asset: row!.hash!})].sort());
	});

	test('replace_ledgers_its_job_before_retiring_the_old_picture', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		// A failure after the old picture is retired (here the settle write) still leaves a ledgered replace job.
		vi.spyOn(PersonalRetirement.prototype, 'markSettle').mockRejectedValueOnce(new Error('kv down'));
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(banner)]);
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([`replaced:${banner.id}`]);
	});

	test('replace_keeps_the_id_and_changes_the_digest', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const before = Date.now();
		const replaced = await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(replaced).toMatchObject({id: banner.id, slot: banner.slot, animated: false, worn_in_count: 0});
		expect(replaced.asset).not.toBe(banner.asset);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, keyOf(replaced))).toBe(true);
		// The old picture is retired, not deleted: the cron deletes it after its grace, if nothing names it then.
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, keyOf(banner))).toBe(true);
		const after = Date.now();
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(banner)]);
		expect(
			await dueBetween(
				PERSONAL_RETIRED_KEY,
				before + PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
				after + PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
			),
		).toEqual([keyOf(banner)]);
		expect(await sortedSet(PERSONAL_SETTLE_KEY)).toEqual([banner.id]);
		expect(
			await dueBetween(
				PERSONAL_SETTLE_KEY,
				before + PERSONAL_NAMEPLATE_SETTLE_MS,
				after + PERSONAL_NAMEPLATE_SETTLE_MS,
			),
		).toEqual([banner.id]);
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([`replaced:${banner.id}`]);
		expect(await dueBetween(PERSONAL_JOBS_KEY, before + PERSONAL_JOB_RETRY_MS, after + PERSONAL_JOB_RETRY_MS)).toEqual([
			`replaced:${banner.id}`,
		]);

		// One replace job: the banner id alone, no hash, no user, no delay.
		const jobs = personalJobs();
		expect(jobs).toHaveLength(1);
		expect(jobs[0]!.payload).toEqual({
			kind: 'personal_replaced',
			nameplateId: banner.id,
			ledgerAt: expect.stringMatching(/^\d+$/),
		});
		expect(jobs[0]!.options?.runAt).toBeUndefined();

		expect(await slotRow(banner.slot)).toMatchObject({state: 'active', hash: replaced.asset, version: 2});
		expect(await new NameplateRepository().getById(BigInt(banner.id))).toMatchObject({hash: replaced.asset});
		expect((await getPersonalById(BigInt(banner.id)))?.hash).toBe(replaced.asset);
	});

	test('replace_of_an_empty_or_missing_slot_is_unknown_nameplate', async () => {
		await replace(0, await still(RED))
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		await replace(banner.slot + 1, await still(BLUE))
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await remove(banner.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		// Deleting.
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		await emptySlot(banner.slot);
		const putObject = vi.spyOn(harness.storageService, 'uploadObject');
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		expect(putObject).not.toHaveBeenCalled();
		// Someone else's slot is not yours: the same slot number names your own slots only.
		const other = await account();
		const theirs = await upload(await still(GREEN), other.token)
			.expect(HTTP_STATUS.OK)
			.execute();
		await replace(theirs.slot, await still(YELLOW))
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
		expect(await slotRow(theirs.slot, other)).toMatchObject({hash: theirs.asset});
	});

	test('racing_replaces_retire_every_loser_and_keep_the_winner', async () => {
		const original = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const [first, second] = await Promise.all([
			replace(original.slot, await still(BLUE))
				.expect(HTTP_STATUS.OK)
				.execute(),
			replace(original.slot, await still(GREEN))
				.expect(HTTP_STATUS.OK)
				.execute(),
		]);
		const row = await slotRow(original.slot);
		expect([first.asset, second.asset]).toContain(row!.hash);
		const winner = row!.hash === first.asset ? first : second;
		const loser = winner === first ? second : first;
		const retired = await sortedSet(PERSONAL_RETIRED_KEY);
		expect(retired.sort()).toEqual([keyOf(original), keyOf(loser)].sort());
		expect(retired).not.toContain(keyOf(winner));
		const byId = await new NameplateRepository().getById(BigInt(original.id));
		expect(byId!.hash).toBe(winner.asset);
		expect(retired).not.toContain(keyOf({id: original.id, asset: byId!.hash}));
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, keyOf(winner))).toBe(true);
		expect(await slotRow(original.slot)).toMatchObject({version: 3});
	});

	test('failed_row_write_retires_the_new_upload', async () => {
		const upsert = vi.spyOn(PersonalNameplateRepository.prototype, 'upsertSlot');
		upsert.mockRejectedValueOnce(new Error('db down'));
		await upload(await still(RED))
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		const retired = await sortedSet(PERSONAL_RETIRED_KEY);
		expect(retired).toHaveLength(1);
		expect(retired[0]).toMatch(STORAGE_KEY);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, retired[0]!)).toBe(true);
		expect((await list().expect(HTTP_STATUS.OK).execute()).nameplates).toEqual([]);

		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		upsert.mockRejectedValueOnce(new Error('db down'));
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		const afterReplace = await sortedSet(PERSONAL_RETIRED_KEY);
		expect(afterReplace).toHaveLength(2);
		const blue = afterReplace.find((key) => key !== retired[0])!;
		expect(blue).toMatch(new RegExp(`^nameplates/${banner.id}/`));
		// The current picture stays current and is not retired; no replace job ran. Its ledger entry was written
		// before the rows (so a retired picture always has a job), which only re-sends unchanged updates.
		expect(afterReplace).not.toContain(keyOf(banner));
		expect(await slotRow(banner.slot)).toMatchObject({hash: banner.asset});
		expect(personalJobs()).toEqual([]);
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([`replaced:${banner.id}`]);
	});

	test('nothing_is_deleted_from_storage_by_these_routes', async () => {
		const deleteObject = vi.spyOn(harness.storageService, 'deleteObject');
		const deleteMedia = vi.spyOn(NameplateImageService.prototype, 'deleteMedia');
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 2});
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		// The same picture again: the same key as the current one.
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		await replace(banner.slot, await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		vi.spyOn(PersonalNameplateRepository.prototype, 'upsertSlot').mockRejectedValueOnce(new Error('db down'));
		await replace(banner.slot, await still(GREEN))
			.expect(HTTP_STATUS.INTERNAL_SERVER_ERROR)
			.execute();
		await remove(0).expect(HTTP_STATUS.NO_CONTENT).execute();
		await remove(1).expect(HTTP_STATUS.NO_CONTENT).execute();
		await getPersonalNameplateService().deleteAllForAccount(createUserID(BigInt(user.userId)));
		expect(deleteObject).not.toHaveBeenCalled();
		expect(deleteMedia).not.toHaveBeenCalled();
		await restore();
	});

	test('replacing_with_the_same_picture_retires_nothing', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const again = await replace(banner.slot, await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(again).toMatchObject({id: banner.id, asset: banner.asset});
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([]);
	});

	test('no_personal_nameplates_trait_refuses_upload_and_wear', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const guild = await createGuild(harness, user.token, 'Wearing Guild');
		const wear = (personalNameplateId: string | null) =>
			createBuilder(harness, user.token)
				.put(`/guilds/${guild.id}/members/@me/cosmetics`)
				.body({personal_nameplate_id: personalNameplateId});
		await wear(banner.id).expect(HTTP_STATUS.OK).execute();
		await setTraits(user, [UserTraits.NO_PERSONAL_NAMEPLATES]);
		await upload(await still(BLUE))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS)
			.execute();
		// The wear half: a save is refused, taking it off is not.
		await wear(banner.id).expect(HTTP_STATUS.FORBIDDEN, APIErrorCodes.MISSING_PERMISSIONS).execute();
		await wear(null).expect(HTTP_STATUS.OK).execute();
		await remove(banner.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
	});

	test('trait_rule_at_zero_does_not_lower_the_limit', async () => {
		// Why Decision 7 exists: a rule with filters only ever raises a value, so this rule leaves the user at 1.
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 0}, {traits: ['banner_capped']});
		await setTraits(user, ['banner_capped']);
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(banner.slot).toBe(0);
		expect((await list().expect(HTTP_STATUS.OK).execute()).limits.max_personal_nameplates).toBe(1);
		await restore();
	});

	test('no_route_path_holds_a_banner_id', async () => {
		const document = JSON.parse(fs.readFileSync(OPENAPI_DOCUMENT, 'utf8')) as {
			paths: Record<string, Record<string, {parameters?: Array<{in: string; name: string}>}>>;
		};
		const personalPaths = Object.keys(document.paths).filter((route) => route.startsWith('/users/@me/nameplates'));
		expect(personalPaths.sort()).toEqual(['/users/@me/nameplates', '/users/@me/nameplates/{slot}']);
		expect(Object.keys(document.paths['/users/@me/nameplates']!).sort()).toEqual(['get', 'post']);
		expect(Object.keys(document.paths['/users/@me/nameplates/{slot}']!).sort()).toEqual(['delete', 'put']);
		for (const route of personalPaths) {
			expect(route).not.toMatch(/\{(id|nameplate_id)\}/);
			for (const operation of Object.values(document.paths[route]!)) {
				const pathParameters = (operation.parameters ?? []).filter((parameter) => parameter.in === 'path');
				expect(pathParameters.map((parameter) => parameter.name)).toEqual(route.endsWith('{slot}') ? ['slot'] : []);
			}
		}

		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		for (const slot of [banner.id, '1420000000000000001', '10', '-1', '01', '0.5', 'x']) {
			await replace(slot, await still(BLUE))
				.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
				.execute();
			await remove(slot).expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY).execute();
		}
		expect(await slotRow(banner.slot)).toMatchObject({state: 'active', hash: banner.asset});
	});

	test('list_leaves_out_empty_slots_and_gives_limits', async () => {
		expect(await list().expect(HTTP_STATUS.OK).execute()).toEqual({
			nameplates: [],
			limits: {max_personal_nameplates: 1, upload_max_bytes: NAMEPLATE_UPLOAD_MAX_SIZE},
		});
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 4});
		const banners: Array<PersonalNameplateResponse> = [];
		for (const colour of [RED, GREEN, BLUE, YELLOW]) {
			banners.push(
				await upload(await still(colour))
					.expect(HTTP_STATUS.OK)
					.execute(),
			);
		}
		await emptySlot(1);
		// A banner being deleted is gone for its owner from the moment they deleted it.
		await remove(3).expect(HTTP_STATUS.NO_CONTENT).execute();
		const listed = await list().expect(HTTP_STATUS.OK).execute();
		expect(listed).toEqual({
			nameplates: [banners[0], banners[2]],
			limits: {max_personal_nameplates: 4, upload_max_bytes: NAMEPLATE_UPLOAD_MAX_SIZE},
		});
		// Another user's list is theirs alone.
		const other = await account();
		expect((await list(other.token).expect(HTTP_STATUS.OK).execute()).nameplates).toEqual([]);
		await restore();
	});

	test('worn_in_count_counts_memberships', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const nameplates = new NameplateRepository();
		// By hand here; wearing (Task 8) writes these rows for real.
		await nameplates.addWearer(BigInt(banner.id), 1420000000000000701n, BigInt(user.userId));
		await nameplates.addWearer(BigInt(banner.id), 1420000000000000702n, BigInt(user.userId));
		const listed = await list().expect(HTTP_STATUS.OK).execute();
		expect(listed.nameplates).toEqual([{...banner, worn_in_count: 2}]);
		const replaced = await replace(banner.slot, await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(replaced.worn_in_count).toBe(2);
	});

	test('delete_marks_deleting_and_queues_one_personal_deleted_job_and_writes_the_ledger', async () => {
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		expect((await getPersonalById(BigInt(banner.id)))?.available).toBe(true);
		const before = Date.now();
		await remove(banner.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect(await slotRow(banner.slot)).toMatchObject({state: 'deleting', hash: banner.asset, version: 2});
		const byId = await new NameplateRepository().getById(BigInt(banner.id));
		expect(byId).toMatchObject({available: false, owner_id: BigInt(user.userId), hash: banner.asset});
		// Off every new payload at once: this process's cache forgot it.
		expect((await getPersonalById(BigInt(banner.id)))?.available).toBe(false);

		const jobs = personalJobs();
		expect(jobs).toHaveLength(1);
		expect(jobs[0]!.payload).toEqual({
			kind: 'personal_deleted',
			nameplateId: banner.id,
			ledgerAt: expect.stringMatching(/^\d+$/),
		});
		expect(jobs[0]!.options?.runAt).toBeUndefined();
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([`deleted:${banner.id}`]);
		expect(
			await dueBetween(PERSONAL_JOBS_KEY, before + PERSONAL_JOB_RETRY_MS, Date.now() + PERSONAL_JOB_RETRY_MS),
		).toEqual([`deleted:${banner.id}`]);
		// The picture goes only when the job finishes (Task 9), through the checked retired set.
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([]);
		expect(harness.storageService.hasObject(Config.s3.buckets.cdn, keyOf(banner))).toBe(true);

		// A second delete while the job runs queues it again (a retry); an empty or missing slot is unknown.
		await remove(banner.slot).expect(HTTP_STATUS.NO_CONTENT).execute();
		expect(personalJobs()).toHaveLength(2);
		expect(await sortedSet(PERSONAL_JOBS_KEY)).toEqual([`deleted:${banner.id}`]);
		await emptySlot(banner.slot);
		await remove(banner.slot).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE).execute();
		await remove(5).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE).execute();
		expect(personalJobs()).toHaveLength(2);
	});

	test('account_deletion_retires_every_picture_and_removes_the_slots', async () => {
		const restore = await setLimitOverride(harness, {max_personal_nameplates: 2});
		const first = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const second = await upload(await still(BLUE))
			.expect(HTTP_STATUS.OK)
			.execute();
		await emptySlot(second.slot);
		await getPersonalNameplateService().deleteAllForAccount(createUserID(BigInt(user.userId)));
		expect(await new PersonalNameplateRepository().listSlots(createUserID(BigInt(user.userId)))).toEqual([]);
		expect(await sortedSet(PERSONAL_RETIRED_KEY)).toEqual([keyOf(first)]);
		for (const banner of [first, second]) {
			expect(await new NameplateRepository().getById(BigInt(banner.id))).toMatchObject({available: false});
			expect((await getPersonalById(BigInt(banner.id)))?.available).toBe(false);
		}
		// Memberships are already gone with the account: no job.
		expect(personalJobs()).toEqual([]);
		await restore();
	});

	test('route_rate_limits_apply', async () => {
		const limited = <T>(request: ReturnType<typeof createBuilder<T>>) => request.header(ENABLE_RATE_LIMITS, 'true');
		// POST and PUT share one bucket of 5 per 10 minutes.
		for (let index = 0; index < 3; index++) {
			await limited(upload('bm90IGFuIGltYWdl'))
				.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
				.execute();
		}
		for (let index = 0; index < 2; index++) {
			await limited(replace(0, 'bm90IGFuIGltYWdl'))
				.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
				.execute();
		}
		const {response} = await limited(upload('bm90IGFuIGltYWdl')).expect(429).executeWithResponse();
		expect(response.headers.get('X-RateLimit-Limit')).toBe('5');
		await limited(replace(0, 'bm90IGFuIGltYWdl')).expect(429).execute();

		for (let index = 0; index < 10; index++) {
			await limited(remove(4)).expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE).execute();
		}
		const deleted = await limited(remove(4)).expect(429).executeWithResponse();
		expect(deleted.response.headers.get('X-RateLimit-Limit')).toBe('10');
		// Another user has their own buckets.
		const other = await account();
		await limited(upload('bm90IGFuIGltYWdl', other.token))
			.expect(HTTP_STATUS.BAD_REQUEST, APIErrorCodes.INVALID_FORM_BODY)
			.execute();
	});

	test('community_banner_routes_are_unchanged_by_personal_rows', async () => {
		// A personal by-id row is not a community's banner: it is never listed or deletable through a guild.
		const banner = await upload(await still(RED))
			.expect(HTTP_STATUS.OK)
			.execute();
		const guild = await createGuild(harness, user.token, 'Own Guild');
		const listed = await createBuilder<Array<NameplateResponse>>(harness, user.token)
			.get(`/guilds/${guild.id}/nameplates`)
			.expect(HTTP_STATUS.OK)
			.execute();
		expect(listed).toEqual([]);
		await createBuilder(harness, user.token)
			.delete(`/guilds/${guild.id}/nameplates/${banner.id}`)
			.expect(HTTP_STATUS.NOT_FOUND, APIErrorCodes.UNKNOWN_NAMEPLATE)
			.execute();
	});

	test('logs_never_pair_user_and_personal_banner', () => {
		expect(logs.entries.length).toBeGreaterThan(0);
		expect(logs.pairing()).toEqual([]);
	});
});
