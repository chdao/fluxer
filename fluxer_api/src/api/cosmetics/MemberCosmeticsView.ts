// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID, createUserID, type GuildID} from '@app/api/BrandedTypes';
import {CosmeticFontRepository} from '@app/api/cosmetics/CosmeticFontRepository';
import {FLAG_BANNERS_FEATURE_KEY, userMayWearFlagBanner} from '@app/api/cosmetics/FlagBannerAvailability';
import {personalLimitMayBeBelow, personalNameplateLimit} from '@app/api/cosmetics/PersonalNameplateAvailability';
import {getPersonalById} from '@app/api/cosmetics/PersonalNameplateCache';
import {PRESET_BANNERS_FEATURE_KEY, userMayWearPresetBanner} from '@app/api/cosmetics/PresetBannerAvailability';
import type {CosmeticFontRow} from '@app/api/database/types/CosmeticsTypes';
import {isGuildUnavailable} from '@app/api/guild_tag/GuildTagRepository';
import {Logger} from '@app/api/Logger';
import {
	currentLimitSnapshot,
	featureAvailableToSomeone,
	featureMayBeOff,
	userHasFeature,
} from '@app/api/limits/FeatureAvailability';
import type {RequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {Guild} from '@app/api/models/Guild';
import type {GuildMember} from '@app/api/models/GuildMember';
import type {User} from '@app/api/models/User';
import {
	INSTANCE_SCOPE,
	isFlagBannerCode,
	isPresetBannerCode,
	NAMEPLATE_FLAGS,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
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

/**
 * What a community banner worn in another community depends on in its source community, read at most this often
 * per source (READY and member lists map many wearers of few sources).
 */
export const SOURCE_CACHE_TTL_MS = 10_000;
const SOURCE_CACHE_MAX_ENTRIES = 1024;
/** Whether a source community lets its banners show in other communities now (null: the community is gone). */
const sourceCache = new Map<string, {expiresAt: number; shown: Promise<boolean>}>();

/** Drops the cached font rows (tests, and admin font changes in this process). */
export function clearMemberCosmeticsCacheForTesting(): void {
	fontCache.clear();
	sourceCache.clear();
}

/** Forgets what this process cached of a source community (its availability or switches just changed here). */
export function forgetCachedNameplateSource(guildId: bigint): void {
	sourceCache.delete(guildId.toString());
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

/**
 * The member's user, for the checks that depend on it: read once per request (the request cache) and in one batch
 * with the other members being mapped. Rejects when the read fails.
 */
function readMemberUser(userId: bigint, requestCache?: RequestCache): Promise<User | null> {
	const cached = requestCache?.memberCosmeticsUsers.get(userId);
	if (cached) return cached;
	const user = readUserBatched(userId);
	if (requestCache) {
		// Every caller sharing `user` handles its rejection; this only keeps an unobserved copy from being reported.
		user.catch(() => {});
		requestCache.memberCosmeticsUsers.set(userId, user);
	}
	return user;
}

async function readMayShow(userId: bigint, requestCache?: RequestCache): Promise<boolean> {
	try {
		return userMayWearCosmetics(await readMemberUser(userId, requestCache));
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
	const allowed = readMayShow(userId, requestCache);
	requestCache?.memberCosmeticsAllowed.set(userId, allowed);
	return allowed;
}

/** What the personal banner's display depends on in the member's community (personal banners spec 5.4, 5.5). */
export type MemberCosmeticsGuild = Pick<Guild, 'id' | 'nameplateFlags' | 'nameplateBlocklist'>;

/**
 * The member's community, for a caller that did not pass it: the guild this request already loaded when there is
 * one, else read once per request. Rejects when the read fails.
 */
async function readCosmeticsGuild(guildId: GuildID, requestCache?: RequestCache): Promise<MemberCosmeticsGuild | null> {
	const loaded = requestCache?.guilds.get(guildId);
	if (loaded) return loaded;
	const cached = requestCache?.memberCosmeticsGuilds.get(guildId);
	if (cached) return cached;
	const guild = import('@app/api/middleware/ServiceSingletons').then(({getGuildRepository}) =>
		getGuildRepository().findUnique(guildId),
	);
	if (requestCache) {
		guild.catch(() => {});
		requestCache.memberCosmeticsGuilds.set(guildId, guild);
	}
	return guild;
}

/**
 * Whether a personal banner in `slot` is within its owner's `max_personal_nameplates`. Free unless a limit rule can
 * resolve the key below `slot + 1` for someone; then the owner (the member) is read like the feature check's user.
 */
async function slotWithinOwnerLimit(userId: bigint, slot: number, requestCache?: RequestCache): Promise<boolean> {
	if (!personalLimitMayBeBelow(slot + 1)) return true;
	const owner = await readMemberUser(userId, requestCache);
	return owner != null && slot < personalNameplateLimit(owner);
}

/**
 * Whether the member's flag banner may be shown (`feature_flag_banners`, flag banners). Free unless a limit rule can
 * turn the feature off; then the member's user is read like the other checks (once per request, in one batch). A
 * failed read hides the flag; it never throws.
 */
async function memberMayShowFlag(member: GuildMember, requestCache?: RequestCache): Promise<boolean> {
	if (!featureMayBeOff(FLAG_BANNERS_FEATURE_KEY, currentLimitSnapshot())) return true;
	try {
		return userMayWearFlagBanner(await readMemberUser(BigInt(member.userId), requestCache));
	} catch (error) {
		// The user only: never with the flag.
		Logger.warn({error, userId: member.userId.toString()}, 'Failed to resolve feature_flag_banners');
		return false;
	}
}

/**
 * The member's flag banner as viewers receive it (flag banners), or null to leave `flag` out: when the member wears
 * none (or a code that is no longer listed), when the community hides flags (`HIDE_FLAGS`), or when
 * `feature_flag_banners` is off for the member. Never changes the banner. A failed guild read logs the community
 * only and gives null; this never throws.
 */
async function resolveFlag(
	member: GuildMember,
	requestCache?: RequestCache,
	guild?: MemberCosmeticsGuild,
): Promise<string | null> {
	const code = member.flagBanner;
	if (!isFlagBannerCode(code)) return null;
	let community: MemberCosmeticsGuild | null;
	try {
		community = guild ?? (await readCosmeticsGuild(member.guildId, requestCache));
	} catch (error) {
		Logger.warn({error, guildId: member.guildId.toString()}, 'Failed to read the community of a worn flag banner');
		return null;
	}
	if (!community) return null;
	if ((community.nameplateFlags & NAMEPLATE_FLAGS.HIDE_FLAGS) !== 0) return null;
	if (!(await memberMayShowFlag(member, requestCache))) return null;
	return code;
}

/**
 * The member's preset banner as viewers receive it (preset name banners), or null to leave `preset` out: when the
 * member wears none (or a code that is no longer listed), or when `feature_preset_banners` is off for the member.
 * No community switch, so no guild is read. Free unless a limit rule can turn the feature off; then the member's
 * user is read like the other checks. A failed read hides the preset and logs the user only; this never throws.
 */
async function resolvePreset(member: GuildMember, requestCache?: RequestCache): Promise<string | null> {
	const code = member.presetBanner;
	if (!isPresetBannerCode(code)) return null;
	if (!featureMayBeOff(PRESET_BANNERS_FEATURE_KEY, currentLimitSnapshot())) return code;
	try {
		return userMayWearPresetBanner(await readMemberUser(BigInt(member.userId), requestCache)) ? code : null;
	} catch (error) {
		// The user only: never with the preset.
		Logger.warn({error, userId: member.userId.toString()}, 'Failed to resolve feature_preset_banners');
		return null;
	}
}

/**
 * The member's personal banner as viewers receive it (personal banners spec 5.5), or null to show the `nameplate_id`
 * slot instead: when the community hides personal banners or blocks this one, or when the banner is not the member's
 * own available personal banner within their limit. Ownership is enforced here, whatever the member row says. A
 * failed read logs the banner id only (never with the user) and gives null; this never throws.
 */
async function resolvePersonalNameplate(
	member: GuildMember,
	requestCache?: RequestCache,
	guild?: MemberCosmeticsGuild,
): Promise<NonNullable<MemberCosmeticsResponse['nameplate']> | null> {
	const nameplateId = member.personalNameplateId!;
	try {
		const community = guild ?? (await readCosmeticsGuild(member.guildId, requestCache));
		if (!community) return null;
		if ((community.nameplateFlags & NAMEPLATE_FLAGS.HIDE_PERSONAL_NAMEPLATES) !== 0) return null;
		if (community.nameplateBlocklist.has(nameplateId)) return null;
		const row = await getPersonalById(nameplateId);
		if (!row?.available || row.guild_id !== PERSONAL_SCOPE || row.slot == null) return null;
		const ownerId = BigInt(member.userId);
		if (row.owner_id !== ownerId) return null;
		if (!(await slotWithinOwnerLimit(ownerId, row.slot, requestCache))) return null;
		return {id: nameplateId.toString(), asset: row.hash, personal: true};
	} catch (error) {
		Logger.warn({error, nameplateId: nameplateId.toString()}, 'Failed to resolve a worn personal banner');
		return null;
	}
}

/**
 * Whether a banner of community `sourceGuildId` may show in another community: the source still exists and is not
 * unavailable (withheld by an enforcement, or its deletion pending: the same rule as community tags). Display-side,
 * so lifting the enforcement shows it again with no write. Cached per source for `SOURCE_CACHE_TTL_MS`; a failed
 * read hides the banner and logs the community only.
 */
function sourceShowsElsewhere(sourceGuildId: bigint): Promise<boolean> {
	const key = sourceGuildId.toString();
	const now = Date.now();
	const cached = sourceCache.get(key);
	if (cached && cached.expiresAt > now) return cached.shown;
	if (sourceCache.size >= SOURCE_CACHE_MAX_ENTRIES) sourceCache.clear();
	const shown = import('@app/api/middleware/ServiceSingletons')
		.then(({getGuildRepository}) => getGuildRepository().findUnique(createGuildID(sourceGuildId)))
		.then(
			(source) =>
				source != null &&
				!isGuildUnavailable(source.features) &&
				(source.nameplateFlags & NAMEPLATE_FLAGS.NO_WEAR_ELSEWHERE) === 0,
		)
		.catch((error) => {
			sourceCache.delete(key);
			Logger.warn({error, guildId: key}, 'Failed to read the source community of a worn banner');
			return false;
		});
	sourceCache.set(key, {expiresAt: now + SOURCE_CACHE_TTL_MS, shown});
	return shown;
}

/**
 * The member's `nameplate_id` slot as shown in its community, or null when it is hidden there. A banner of another
 * community (not the instance's, not this community's own) is hidden when this community does not show banners from
 * other communities (`HIDE_EXTERNAL_NAMEPLATES`, the member's community read as for personal banners), and when its
 * source no longer lets it show elsewhere (`sourceShowsElsewhere`). A failed read hides it; this never throws.
 */
async function resolveSlotNameplate(
	member: GuildMember,
	requestCache?: RequestCache,
	guild?: MemberCosmeticsGuild,
): Promise<NonNullable<MemberCosmeticsResponse['nameplate']> | null> {
	if (member.nameplateId == null || member.nameplateHash == null) return null;
	const source = member.nameplateSourceGuildId;
	const foreign = source != null && source !== INSTANCE_SCOPE && source !== BigInt(member.guildId);
	if (foreign) {
		try {
			const community = guild ?? (await readCosmeticsGuild(member.guildId, requestCache));
			if (!community) return null;
			if ((community.nameplateFlags & NAMEPLATE_FLAGS.HIDE_EXTERNAL_NAMEPLATES) !== 0) return null;
		} catch (error) {
			Logger.warn({error, guildId: member.guildId.toString()}, 'Failed to read the community of a worn banner');
			return null;
		}
		if (!(await sourceShowsElsewhere(source))) return null;
	}
	return {id: member.nameplateId.toString(), asset: member.nameplateHash};
}

/**
 * The `cosmetics` key of a member object (spec 5.5), or null to omit it: when the member wears nothing, when
 * the instance turned `feature_member_cosmetics` off for them, or when the worn font is gone. It carries the
 * banner id and hash and the font's id, hash, format and family, and never the banner's source community.
 *
 * The banner is the member's personal banner when it is displayed here (`resolvePersonalNameplate`, with
 * `personal: true`), else the `nameplate_id` slot, the fallback, from its denormalised hash. `guild` is the
 * member's community when the caller holds it; otherwise it is read once per request, and only for a member who
 * wears a personal banner or a flag. `flag` is the flag banner code when it is shown (`resolveFlag`), else the key
 * is absent; `preset` likewise the preset banner code (`resolvePreset`), and never next to a shown `flag`. A
 * member who wears nothing costs no read, and this never throws.
 */
export async function resolveMemberCosmetics(
	member: GuildMember,
	requestCache?: RequestCache,
	guild?: MemberCosmeticsGuild,
): Promise<MemberCosmeticsResponse | null> {
	const hasPersonal = member.personalNameplateId != null;
	const hasNameplate = member.nameplateId != null && member.nameplateHash != null;
	const hasFont = member.nameFontId != null && member.nameFontHash != null;
	const hasFlag = member.flagBanner != null;
	const hasPreset = member.presetBanner != null;
	if (!hasPersonal && !hasNameplate && !hasFont && !hasFlag && !hasPreset) return null;
	if (!(await memberMayShowCosmetics(member, requestCache))) return null;
	const [personal, nameFont, flag, preset] = await Promise.all([
		hasPersonal ? resolvePersonalNameplate(member, requestCache, guild) : null,
		hasFont ? resolveFont(member) : null,
		hasFlag ? resolveFlag(member, requestCache, guild) : null,
		hasPreset ? resolvePreset(member, requestCache) : null,
	]);
	// The flag and the preset never change which banner is reported: `nameplate` is what it would be without one. A banner from
	// another community shows only while that community lets it (`resolveSlotNameplate`).
	const nameplate = personal ?? (hasNameplate ? await resolveSlotNameplate(member, requestCache, guild) : null);
	if (!nameplate && !nameFont && !flag && !preset) return null;
	const cosmetics: MemberCosmeticsResponse = {nameplate, name_font: nameFont};
	// One of flag and preset: a row a mixed-version rollout left with both shows the flag only (the stored preset stays
	// until the member next saves).
	if (flag) cosmetics.flag = flag;
	else if (preset) cosmetics.preset = preset;
	return cosmetics;
}

async function resolveFont(member: GuildMember): Promise<MemberCosmeticsResponse['name_font']> {
	const font = await getFont(member.nameFontId!).catch((error) => {
		Logger.warn({error, fontId: member.nameFontId!.toString()}, 'Failed to read a worn cosmetic font');
		return null;
	});
	if (!font?.available) return null;
	return {id: font.font_id.toString(), asset: member.nameFontHash!, format: font.format, family: font.family};
}
