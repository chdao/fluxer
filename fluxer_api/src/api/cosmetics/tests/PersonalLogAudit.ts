// SPDX-License-Identifier: AGPL-3.0-or-later

import {Logger} from '@app/api/Logger';
import type {LoggerInterface} from '@fluxer/logger/src/LoggerInterface';
import {vi} from 'vitest';

/**
 * Lesson b of the personal banners plan, as a test aid: no log line pairs a user with a personal banner. Records
 * every line the API's `Logger` writes while installed (the test setup's logger, spied on per test, since a test's
 * `vi.restoreAllMocks()` takes the spies off again) so that a test file can check them all at its end.
 */

export interface RecordedLogEntry {
	level: string;
	fields: unknown;
	message: string | undefined;
}

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

/** Keys naming a user, and keys naming a banner or its picture, in a line's fields at any depth. */
const USER_KEYS = new Set(['userId', 'user_id', 'ownerId', 'owner_id', 'wearerId', 'targetUserId', 'actorId']);
const BANNER_KEYS = new Set([
	'nameplateId',
	'nameplate_id',
	'personalNameplateId',
	'personal_nameplate_id',
	'nameplateHash',
	'nameplate_hash',
	'hash',
	'asset',
	'storageKey',
	's3Key',
]);

export class PersonalLogAudit {
	readonly entries: Array<RecordedLogEntry> = [];

	/** Spies on the setup logger's methods; call in `beforeEach` (after any `vi.restoreAllMocks`). */
	install(): void {
		// The setup logger's `child` answers the logger itself, which is the object `Logger` forwards to.
		const base = Logger.child({}) as LoggerInterface & Record<string, unknown>;
		for (const level of LEVELS) {
			vi.spyOn(base, level).mockImplementation(((fields: object | string, message?: string) => {
				if (typeof fields === 'string') this.entries.push({level, fields: null, message: fields});
				else this.entries.push({level, fields, message});
			}) as never);
		}
	}

	/**
	 * The lines whose fields name both a user and a banner (by key, at any depth), or whose text holds both one of
	 * `userIds` and one of `bannerValues` (banner ids and hashes the test knows of).
	 */
	pairing(userIds: Iterable<string> = [], bannerValues: Iterable<string> = []): Array<RecordedLogEntry> {
		const users = [...userIds];
		const banners = [...bannerValues];
		return this.entries.filter((entry) => {
			const keys = collectKeys(entry.fields);
			if ([...keys].some((key) => USER_KEYS.has(key)) && [...keys].some((key) => BANNER_KEYS.has(key))) return true;
			const text = `${entry.message ?? ''} ${serialise(entry.fields)}`;
			return users.some((id) => text.includes(id)) && banners.some((value) => text.includes(value));
		});
	}
}

function collectKeys(value: unknown, into = new Set<string>(), depth = 0): Set<string> {
	if (depth > 6 || value == null || typeof value !== 'object') return into;
	if (value instanceof Error) return into;
	for (const [key, inner] of Object.entries(value)) {
		into.add(key);
		collectKeys(inner, into, depth + 1);
	}
	return into;
}

function serialise(value: unknown): string {
	try {
		return JSON.stringify(value, (_key, inner: unknown) => {
			if (typeof inner === 'bigint') return inner.toString();
			if (inner instanceof Error) return {name: inner.name, message: inner.message};
			return inner;
		});
	} catch {
		return '';
	}
}
