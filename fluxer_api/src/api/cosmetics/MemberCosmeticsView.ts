// SPDX-License-Identifier: AGPL-3.0-or-later

import {createUserID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import type {CosmeticFontRow} from '@app/api/database/types/CosmeticsTypes';
import {Logger} from '@app/api/Logger';
import {
	currentLimitSnapshot,
	featureAvailableToSomeone,
	featureMayBeOff,
	userHasFeature,
} from '@app/api/limits/FeatureAvailability';
import type {RequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {GuildMember} from '@app/api/models/GuildMember';
import type {User} from '@app/api/models/User';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import type {MemberCosmeticsResponse} from '@fluxer/schema/src/domains/guild/GuildMemberSchemas';

const FEATURE_KEY = 'feature_member_cosmetics' satisfies LimitKey;
/**
 * Font rows are read at most this often per id: READY and member lists map many wearers of few fonts. So another
 * API process may serve a font as available this long after it was hidden; a deleted font's file is kept at least
 * this long (`FONT_DELETION_DELAY_MS`).
 */
export const FONT_CACHE_TTL_MS = 10_000;
const FONT_CACHE_MAX_ENTRIES = 256;

const fontRepository = new CosmeticFontRepository();
const fontCache = new Map<string, {expiresAt: number; row: Promise<CosmeticFontRow | null>}>();

/** Drops the cached font rows (tests, and admin font changes in this process). */
export function clearMemberCosmeticsCacheForTesting(): void {
	fontCache.clear();
}

export function forgetCachedCosmeticFont(fontId: bigint): void {
	fontCache.delete(fontId.toString());
}

function getFont(fontId: bigint): Promise<CosmeticFontRow | null> {
	const key = fontId.toString();
	const now = Date.now();
	const cached = fontCache.get(key);
	if (cached && cached.expiresAt > now) return cached.row;
	if (fontCache.size >= FONT_CACHE_MAX_ENTRIES) fontCache.clear();
	const row = fontRepository.get(fontId).catch((error) => {
		fontCache.delete(key);
		throw error;
	});
	fontCache.set(key, {expiresAt: now + FONT_CACHE_TTL_MS, row});
	return row;
}

/**
 * Whether member cosmetics can work for at least someone under this configuration, so the instance advertises
 * the capability (discovery's `features.member_cosmetics`, READY's `gateway_features`). False only when the limits
 * turn `feature_member_cosmetics` off for everyone.
 */
export function memberCosmeticsAvailable(snapshot: LimitConfigSnapshot | null = currentLimitSnapshot()): boolean {
	return featureAvailableToSomeone(FEATURE_KEY, snapshot);
}

/** The user's `feature_member_cosmetics` (spec 5.4 step 4): 1 lets them wear, 0 refuses and hides. */
export function userMayWearCosmetics(user: User | null): boolean {
	return userHasFeature(FEATURE_KEY, user);
}

/** Users whose `feature_member_cosmetics` is wanted in this turn of the event loop, read together. */
let pendingUsers: Map<bigint, Array<{resolve: (user: User | null) => void; reject: (error: unknown) => void}>> | null =
	null;

/**
 * Reads a user for the feature check, batched: every lookup made while one batch is pending (the members of a
 * READY or a member list, mapped concurrently) is answered by one `listUsers` read.
 */
function readUserBatched(userId: bigint): Promise<User | null> {
	return new Promise((resolve, reject) => {
		if (!pendingUsers) {
			const batch = new Map<bigint, Array<{resolve: (user: User | null) => void; reject: (error: unknown) => void}>>();
			pendingUsers = batch;
			setImmediate(() => {
				pendingUsers = null;
				void flushUserBatch(batch);
			});
		}
		const waiters = pendingUsers.get(userId) ?? [];
		waiters.push({resolve, reject});
		pendingUsers.set(userId, waiters);
	});
}

async function flushUserBatch(
	batch: Map<bigint, Array<{resolve: (user: User | null) => void; reject: (error: unknown) => void}>>,
): Promise<void> {
	try {
		const {getUserRepository} = await import('@app/api/middleware/ServiceSingletons');
		const users = await getUserRepository().listUsers([...batch.keys()].map((id) => createUserID(id)));
		const byId = new Map(users.map((user) => [BigInt(user.id), user]));
		for (const [userId, waiters] of batch) {
			for (const waiter of waiters) waiter.resolve(byId.get(userId) ?? null);
		}
	} catch (error) {
		for (const waiters of batch.values()) {
			for (const waiter of waiters) waiter.reject(error);
		}
	}
}

async function readMayShow(userId: bigint): Promise<boolean> {
	try {
		return userMayWearCosmetics(await readUserBatched(userId));
	} catch (error) {
		// A member object is never refused for its cosmetics: without the user, the key is left out.
		Logger.warn({error, userId: userId.toString()}, 'Failed to resolve feature_member_cosmetics');
		return false;
	}
}

/**
 * Whether the member's cosmetics may be shown. Free unless a limit rule can turn the feature off; then the user
 * is read once per request (the request cache) and in one batch with the other members being mapped.
 */
function memberMayShowCosmetics(member: GuildMember, requestCache?: RequestCache): Promise<boolean> {
	if (!featureMayBeOff(FEATURE_KEY, currentLimitSnapshot())) return Promise.resolve(true);
	const userId = BigInt(member.userId);
	const cached = requestCache?.memberCosmeticsAllowed.get(userId);
	if (cached) return cached;
	const allowed = readMayShow(userId);
	requestCache?.memberCosmeticsAllowed.set(userId, allowed);
	return allowed;
}

/**
 * The `cosmetics` key of a member object (spec 5.5), or null to omit it: when the member wears nothing, when
 * the instance turned `feature_member_cosmetics` off for them, or when the worn font is gone. It carries the
 * banner id and hash and the font's id, hash, format and family, and never the banner's source community.
 * A member who wears nothing costs no read, and this never throws.
 */
export async function resolveMemberCosmetics(
	member: GuildMember,
	requestCache?: RequestCache,
): Promise<MemberCosmeticsResponse | null> {
	const hasNameplate = member.nameplateId != null && member.nameplateHash != null;
	const hasFont = member.nameFontId != null && member.nameFontHash != null;
	if (!hasNameplate && !hasFont) return null;
	if (!(await memberMayShowCosmetics(member, requestCache))) return null;
	let nameFont: MemberCosmeticsResponse['name_font'] = null;
	if (hasFont) {
		const font = await getFont(member.nameFontId!).catch((error) => {
			Logger.warn({error, fontId: member.nameFontId!.toString()}, 'Failed to read a worn cosmetic font');
			return null;
		});
		if (font?.available) {
			nameFont = {id: font.font_id.toString(), asset: member.nameFontHash!, format: font.format, family: font.family};
		}
	}
	const nameplate = hasNameplate ? {id: member.nameplateId!.toString(), asset: member.nameplateHash!} : null;
	if (!nameplate && !nameFont) return null;
	return {nameplate, name_font: nameFont};
}
