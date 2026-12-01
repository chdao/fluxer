// SPDX-License-Identifier: AGPL-3.0-or-later

/** The resolver's per-process cache (community tags, charles/fluxer-native#1530): shared reads, failures, bounds. */

import {setGuildTagClockForTesting, TtlCache} from '@app/api/guild_tag/GuildTagResolver';
import {afterEach, describe, expect, test} from 'vitest';

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return {promise, resolve, reject};
}

/** A loader whose reads are answered by hand, in the order they were made. */
function manualLoader() {
	const reads: Array<{keys: Array<string>; answer: Deferred<Map<string, string>>}> = [];
	const load = (keys: Array<string>) => {
		const answer = deferred<Map<string, string>>();
		reads.push({keys, answer});
		return answer.promise;
	};
	return {reads, load};
}

function values(keys: Array<string>, prefix = 'v'): Map<string, string> {
	return new Map(keys.map((key) => [key, `${prefix}:${key}`]));
}

async function settle(): Promise<void> {
	for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
}

describe('Community tags: resolver cache', () => {
	afterEach(() => setGuildTagClockForTesting(null));

	test('a_shared_read_that_fails_is_never_an_unhandled_rejection', async () => {
		const unhandled: Array<unknown> = [];
		const onUnhandled = (reason: unknown) => void unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			const cache = new TtlCache<string>(10, 60_000);
			const {reads, load} = manualLoader();
			// A reads `a`; B shares A's read of `a` and reads `b` itself.
			const first = cache.getMany(['a'], load);
			const second = cache.getMany(['a', 'b'], load);
			expect(reads.map((read) => read.keys)).toEqual([['a'], ['b']]);
			// B's own read fails first, then A's read (which B was sharing) fails too.
			reads[1]!.answer.reject(new Error('b failed'));
			await expect(second).rejects.toThrow('b failed');
			reads[0]!.answer.reject(new Error('a failed'));
			await expect(first).rejects.toThrow('a failed');
			await settle();
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	test('a_caller_never_drops_a_newer_read_of_the_same_key', async () => {
		const cache = new TtlCache<string>(10, 60_000);
		const {reads, load} = manualLoader();
		const old = cache.getMany(['k'], load);
		// Forgotten while the first read runs: the next caller starts a newer read.
		cache.forget('k');
		const newer = cache.getMany(['k'], load);
		expect(reads).toHaveLength(2);
		reads[0]!.answer.resolve(values(['k'], 'old'));
		expect((await old).get('k')).toBe('old:k');
		// The first caller is done; a third caller shares the newer read still running, it does not start another.
		const third = cache.getMany(['k'], load);
		expect(reads).toHaveLength(2);
		reads[1]!.answer.resolve(values(['k'], 'new'));
		expect((await newer).get('k')).toBe('new:k');
		expect((await third).get('k')).toBe('new:k');
		// The stale read was not cached over the newer one.
		expect((await cache.getMany(['k'], load)).get('k')).toBe('new:k');
		expect(reads).toHaveLength(2);
	});

	test('forgetting_and_priming_keep_nothing_per_key_beyond_its_entry', async () => {
		const cache = new TtlCache<string>(10, 60_000);
		for (let index = 0; index < 1000; index++) cache.forget(`gone-${index}`);
		expect(cache.trackedKeys()).toBe(0);
		for (let index = 0; index < 1000; index++) cache.prime(`primed-${index}`, 'x');
		// At most `max` entries, and nothing else per key.
		expect(cache.trackedKeys()).toBe(10);
		const {reads, load} = manualLoader();
		const pending = cache.getMany(['read'], load);
		cache.forget('read');
		reads[0]!.answer.resolve(values(['read']));
		await pending;
		expect(cache.trackedKeys()).toBe(10);
	});

	test('a_failed_read_is_not_cached', async () => {
		const cache = new TtlCache<string>(10, 60_000);
		const {reads, load} = manualLoader();
		const failing = cache.getMany(['k'], load);
		reads[0]!.answer.reject(new Error('down'));
		await expect(failing).rejects.toThrow('down');
		const retry = cache.getMany(['k'], load);
		expect(reads).toHaveLength(2);
		reads[1]!.answer.resolve(values(['k']));
		expect((await retry).get('k')).toBe('v:k');
	});
});
