// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Personal preset banners: who owns each of `PERSONAL_PRESET_BANNER_CODES`. A personal code is a built-in banner
 * like the others, drawn by every client wherever it is worn, but only its owners may put it on; anyone else's save
 * is refused exactly like a code that does not exist (the request schema of `memberCosmeticsUpdateRequestFor`, and
 * `INVALID_PRESET` in the wear check). Owners are server config, never code or data:
 *
 * `FLUXER_PERSONAL_PRESETS=code:userId[,userId...][;code:userId...]`
 *
 * Read once, on first use, by every process that checks a wear (the api and the worker). An entry with a code that
 * is not personal, or an id that is not a snowflake, is left out, with one warning that names no id. Unset or empty:
 * nobody owns any.
 */

import {Logger} from '@app/api/Logger';
import {readOptionalEnv} from '@app/api/utils/IntegerOptions';
import {
	isPersonalPresetBannerCode,
	PERSONAL_PRESET_BANNER_CODES,
	type PersonalPresetBannerCode,
} from '@fluxer/constants/src/CosmeticsConstants';

export const PERSONAL_PRESETS_ENV = 'FLUXER_PERSONAL_PRESETS';

const MAX_SNOWFLAKE = (1n << 64n) - 1n;

/** The owners of each personal code, as parsed from the setting. */
export type PersonalPresetOwners = ReadonlyMap<PersonalPresetBannerCode, ReadonlySet<bigint>>;

export interface ParsedPersonalPresets {
	owners: PersonalPresetOwners;
	/** How many entries (a code or an id) were left out. */
	ignored: number;
}

function parseSnowflake(text: string): bigint | null {
	if (!/^[1-9][0-9]{0,19}$/.test(text)) return null;
	const value = BigInt(text);
	return value <= MAX_SNOWFLAKE ? value : null;
}

/** Parses the setting's text. Pure: logs nothing (`personalPresetOwners` warns). */
export function parsePersonalPresets(raw: string | undefined): ParsedPersonalPresets {
	const owners = new Map<PersonalPresetBannerCode, Set<bigint>>();
	let ignored = 0;
	for (const entry of (raw ?? '').split(';')) {
		const trimmed = entry.trim();
		if (trimmed === '') continue;
		const colon = trimmed.indexOf(':');
		const code = colon < 0 ? trimmed : trimmed.slice(0, colon).trim();
		if (colon < 0 || !isPersonalPresetBannerCode(code)) {
			ignored += 1;
			continue;
		}
		const ids = owners.get(code) ?? new Set<bigint>();
		for (const part of trimmed.slice(colon + 1).split(',')) {
			const text = part.trim();
			if (text === '') continue;
			const id = parseSnowflake(text);
			if (id == null) ignored += 1;
			else ids.add(id);
		}
		if (ids.size > 0) owners.set(code, ids);
	}
	return {owners, ignored};
}

let cached: PersonalPresetOwners | undefined;

/** The owners from `FLUXER_PERSONAL_PRESETS`, read and parsed once per process. */
export function personalPresetOwners(): PersonalPresetOwners {
	if (cached === undefined) {
		const {owners, ignored} = parsePersonalPresets(readOptionalEnv(PERSONAL_PRESETS_ENV));
		if (ignored > 0) {
			Logger.warn(
				{ignored},
				`${PERSONAL_PRESETS_ENV} has entries that are not a personal preset code with snowflake ids; they are ignored`,
			);
		}
		cached = owners;
	}
	return cached;
}

/** The personal codes `userId` owns, in `PERSONAL_PRESET_BANNER_CODES` order; empty for everyone else. */
export function personalPresetsOf(userId: bigint): Array<PersonalPresetBannerCode> {
	const owners = personalPresetOwners();
	return PERSONAL_PRESET_BANNER_CODES.filter((code) => owners.get(code)?.has(userId) === true);
}

/**
 * Whether `userId` may choose the preset `code`: any shared code, and a personal code only for its owners. A code
 * that is not a preset at all is not this function's to refuse (`isPresetBannerCode` is checked first).
 */
export function userMayChoosePreset(userId: bigint, code: string): boolean {
	if (!isPersonalPresetBannerCode(code)) return true;
	return personalPresetOwners().get(code)?.has(userId) === true;
}

/** Tests: forget the parsed setting, so the next use reads the environment again. */
export function resetPersonalPresetsForTesting(): void {
	cached = undefined;
}
