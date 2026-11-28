// SPDX-License-Identifier: AGPL-3.0-or-later

import {MediaService} from '@app/api/infrastructure/MediaService';
import {afterEach, describe, expect, it, vi} from 'vitest';

const METADATA = {
	format: 'png',
	content_type: 'image/png',
	content_hash: 'hash',
	size: 3,
	width: 32,
	height: 32,
	nsfw: false,
};

/** Answers every media proxy call with `METADATA`; nothing leaves the process. */
function stubProxy(): {bodies: Array<unknown>; timeouts: Array<number>} {
	const bodies: Array<unknown> = [];
	const timeouts: Array<number> = [];
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
		timeouts.push(ms);
		return timeout(ms);
	});
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		bodies.push(JSON.parse(String(init?.body)));
		return new Response(JSON.stringify(METADATA), {status: 200, headers: {'content-type': 'application/json'}});
	});
	return {bodies, timeouts};
}

describe('MediaService.getMetadata options', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('passes follow_redirects false to the proxy and keeps it absent by default', async () => {
		const {bodies} = stubProxy();
		const media = new MediaService();
		await media.getMetadata({
			type: 'external',
			url: 'https://a.example.com/x.png',
			nsfw: 'block',
			follow_redirects: false,
		});
		await media.getMetadata({type: 'external', url: 'https://a.example.com/x.png', nsfw: 'block'});
		expect(bodies).toEqual([
			{type: 'external', url: 'https://a.example.com/x.png', nsfw: 'block', follow_redirects: false, version: 2},
			{type: 'external', url: 'https://a.example.com/x.png', nsfw: 'block', version: 2},
		]);
	});

	it('uses a per-call timeout when one is given and the default otherwise', async () => {
		const {timeouts} = stubProxy();
		const media = new MediaService();
		await media.getMetadata({type: 'external', url: 'https://a.example.com/x.png', nsfw: 'block'}, {timeoutMs: 5_000});
		await media.getMetadata(
			{type: 'external', url: 'https://a.example.com/x.png', nsfw: 'block'},
			{sizeBytes: 1_000, timeoutMs: 1_234},
		);
		await media.getMetadata({type: 'external', url: 'https://a.example.com/x.png', nsfw: 'block'});
		expect(timeouts).toEqual([5_000, 1_234, 30_000]);
	});
});
