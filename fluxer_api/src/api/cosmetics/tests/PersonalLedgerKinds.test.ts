// SPDX-License-Identifier: AGPL-3.0-or-later

import type {PersonalClearJob} from '@app/api/cosmetics/CosmeticsCleanup';
import {
	PERSONAL_JOBS_KEY,
	PersonalLedger,
	PersonalRetirement,
	parsePersonalLedgerEntry,
} from '@app/api/cosmetics/PersonalRetirement';
import {describe, expect, test} from 'vitest';

/** A sorted-set store with only what the ledger uses. */
class FakeKv {
	readonly sets = new Map<string, Map<string, number>>();

	async zadd(key: string, score: number, member: string): Promise<number> {
		const set = this.sets.get(key) ?? new Map<string, number>();
		set.set(member, score);
		this.sets.set(key, set);
		return 1;
	}

	async zrem(key: string, ...members: Array<string>): Promise<number> {
		const set = this.sets.get(key);
		let removed = 0;
		for (const member of members) if (set?.delete(member)) removed++;
		return removed;
	}

	async zrangebyscore(
		key: string,
		min: string | number,
		max: string | number,
		...rest: Array<string | number>
	): Promise<Array<string>> {
		const low = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
		const high = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
		const limit = rest[0] === 'LIMIT' ? Number(rest[2]) : Number.POSITIVE_INFINITY;
		return [...(this.sets.get(key) ?? new Map()).entries()]
			.filter(([, score]) => score >= low && score <= high)
			.sort((a, b) => a[1] - b[1])
			.slice(0, limit)
			.map(([member]) => member);
	}
}

const GUILD = 1541000000000000001n;

describe('Personal ledger: the community banner switch walks (#1541)', () => {
	test('entries_round_trip_to_their_jobs', () => {
		expect(PersonalLedger.externalDisplay(GUILD)).toBe(`external_display:${GUILD}`);
		expect(PersonalLedger.wearElsewhere(GUILD)).toBe(`wear_elsewhere:${GUILD}`);
		expect(parsePersonalLedgerEntry(PersonalLedger.externalDisplay(GUILD))).toEqual({
			kind: 'external_display_changed',
			guildId: GUILD,
		});
		expect(parsePersonalLedgerEntry(PersonalLedger.wearElsewhere(GUILD))).toEqual({
			kind: 'wear_elsewhere_disabled',
			guildId: GUILD,
		});
		expect(parsePersonalLedgerEntry('wear_elsewhere:abc')).toBeNull();
		expect(parsePersonalLedgerEntry('external_displays:1')).toBeNull();
	});

	test('overdue_entries_are_queued_again_and_kept_until_done', async () => {
		const kv = new FakeKv();
		let now = 1_000_000;
		const ledger = new PersonalRetirement(kv, () => now);
		const external = await ledger.ledgerAdd(PersonalLedger.externalDisplay(GUILD));
		await ledger.ledgerAdd(PersonalLedger.wearElsewhere(GUILD));
		now += 60 * 60 * 1000;
		const queued: Array<PersonalClearJob> = [];
		const count = await ledger.requeueOverdue(now, 10, async (job) => {
			queued.push(job);
		});
		expect(count).toBe(2);
		expect(queued.map((job) => job.kind).sort()).toEqual(['external_display_changed', 'wear_elsewhere_disabled']);
		for (const job of queued) {
			expect(job).toMatchObject({guildId: GUILD});
			expect(job.ledgerAt).toBeGreaterThan(external);
		}
		// Still on the ledger, at the new score, until the job finishes.
		expect([...(kv.sets.get(PERSONAL_JOBS_KEY)?.keys() ?? [])].sort()).toEqual(
			[PersonalLedger.externalDisplay(GUILD), PersonalLedger.wearElsewhere(GUILD)].sort(),
		);
		const done = queued.find((job) => job.kind === 'wear_elsewhere_disabled')!;
		await ledger.ledgerDone(PersonalLedger.wearElsewhere(GUILD), done.ledgerAt);
		expect([...(kv.sets.get(PERSONAL_JOBS_KEY)?.keys() ?? [])]).toEqual([PersonalLedger.externalDisplay(GUILD)]);
	});
});
