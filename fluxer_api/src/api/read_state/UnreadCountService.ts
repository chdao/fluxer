// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, GuildID, MessageID, UserID} from '@app/api/BrandedTypes';
import type {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {
	channelToContentWarningView,
	computeEffectiveChannelNsfw,
	guildResponseToContentWarningView,
} from '@app/api/channel/utils/EffectiveContentWarning';
import {THREAD_CHANNEL_TYPES} from '@app/api/experiment/ChannelThreadsGate';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import {Logger} from '@app/api/Logger';
import type {Channel} from '@app/api/models/Channel';
import type {MuteConfiguration} from '@app/api/models/MuteConfiguration';
import type {ReadState} from '@app/api/models/ReadState';
import type {UserGuildSettings} from '@app/api/models/UserGuildSettings';
import {loadChannelMeta} from '@app/api/read_state/ReadStateChannelMeta';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {ReadStateFlags, THREAD_ONLY_CHANNEL_TYPES} from '@fluxer/constants/src/ThreadConstants';
import {
	UNREAD_COUNT_CAP,
	UNREAD_COUNT_CONCURRENCY,
	UNREAD_COUNT_MAX_BUCKETS,
	UNREAD_COUNT_MAX_CHANNELS,
	UNREAD_COUNT_VIEWABLE_TIMEOUT_MS,
} from '@fluxer/constants/src/UnreadCountConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {createSnowflakeFromTimestamp, FLUXER_EPOCH} from '@fluxer/snowflake/src/Snowflake';

export interface UnreadCountEntry {
	channelId: ChannelID;
	/** The read marker the count starts after; null counts from the channel's start. */
	lastMessageId: MessageID | null;
	/** 0..=UNREAD_COUNT_CAP; the cap means "the cap or more". */
	unreadCount: number;
	/** The newest message the count knows of; null for a channel without messages. */
	unreadThrough: MessageID | null;
}

export interface UnreadCountServiceOptions {
	/** The most one `getViewableChannels` call may take (tests shorten it). */
	viewableTimeoutMs?: number;
}

type CountingRepository = Pick<MessageDataRepository, 'countMessagesAfter' | 'getChannelStates'>;
type GatewayAuthority = Pick<IGatewayService, 'getViewableChannels' | 'getUserPermissions' | 'getGuildData'>;
interface Memberships {
	getUserGuildIds(userId: UserID): Promise<Array<GuildID>>;
}
/** The channel rows the age gate reads (only for a user who may not open age-restricted channels). */
interface ChannelRows {
	listChannels(channelIds: Array<ChannelID>): Promise<Array<Channel>>;
}

const META_CONCURRENCY = 16;
const READ_HISTORY = Permissions.VIEW_CHANNEL | Permissions.READ_MESSAGE_HISTORY;
/** The channel types the age gate of a message read applies to (`BaseChannelAuthService.getGuildChannelAuth`). */
const AGE_GATED_CHANNEL_TYPES: ReadonlySet<number> = new Set([
	ChannelTypes.GUILD_TEXT,
	ChannelTypes.GUILD_ANNOUNCEMENT,
	ChannelTypes.GUILD_VOICE,
	ChannelTypes.GUILD_STAGE_VOICE,
	ChannelTypes.GUILD_LINK,
	...THREAD_ONLY_CHANNEL_TYPES,
]);

/**
 * Unread counts (spec section 6.3): which channels a user may get a count for, and the counts. A channel passes when its
 * meta loads, it belongs to a community, it is neither a category nor a thread, the user is a member of that
 * community, the gateway lists it among the user's viewable channels, and the user may read its messages as
 * `GET /channels/{id}/messages` would let them: Read Message History in the channel (without it, the community's
 * message history cutoff, and then only messages from the cutoff on are counted), and the age gate of an
 * age-restricted channel. Every other channel is left out of the answer without a reason, so an answer never says
 * whether a channel exists.
 */
export class UnreadCountService {
	private readonly viewableTimeoutMs: number;

	constructor(
		private readonly messages: CountingRepository,
		private readonly gateway: GatewayAuthority,
		private readonly memberships: Memberships,
		private readonly channels: ChannelRows,
		options: UnreadCountServiceOptions = {},
	) {
		this.viewableTimeoutMs = options.viewableTimeoutMs ?? UNREAD_COUNT_VIEWABLE_TIMEOUT_MS;
	}

	/**
	 * Authorises, then counts. `markers` gives the read marker of a channel; absent = no read state. `guildIds` is
	 * the user's membership when the caller has it, else it is loaded. `nsfwAllowed` is whether the user may open
	 * age-restricted channels (`canUserAccessNsfwContent`). Never throws for one channel: a channel that fails is
	 * left out. Once `signal` is aborted no new count starts; the counts already finished are returned. Entries come
	 * in the order of `channelIds`, each channel once, at most `UNREAD_COUNT_MAX_CHANNELS`.
	 */
	async countFor(params: {
		userId: UserID;
		channelIds: ReadonlyArray<ChannelID>;
		markers: ReadonlyMap<ChannelID, MessageID | null>;
		nsfwAllowed: boolean;
		guildIds?: ReadonlySet<GuildID>;
		signal?: AbortSignal;
		/** Called with each entry as soon as it is counted, before the whole answer is ready. */
		onEntry?: (entry: UnreadCountEntry) => void;
	}): Promise<Array<UnreadCountEntry>> {
		const {userId, markers, signal, onEntry} = params;
		const channelIds = [...new Set(params.channelIds)].slice(0, UNREAD_COUNT_MAX_CHANNELS);
		if (channelIds.length === 0 || signal?.aborted) return [];

		const allowed = await this.authorise(userId, channelIds, params.guildIds, params.nsfwAllowed, signal);
		if (allowed.size === 0 || signal?.aborted) return [];
		const order = channelIds.filter((channelId) => allowed.has(channelId));

		const counted = new Map<ChannelID, UnreadCountEntry>();
		await runConcurrently(order, UNREAD_COUNT_CONCURRENCY, signal, async (channelId) => {
			const lastMessageId = markers.get(channelId) ?? null;
			// Without Read Message History only messages from the history cutoff on can be read, so only they count.
			const floor = allowed.get(channelId) ?? null;
			const after = floor !== null && (lastMessageId === null || floor > lastMessageId) ? floor : lastMessageId;
			try {
				const {count, through} = await this.messages.countMessagesAfter(
					channelId,
					after,
					UNREAD_COUNT_CAP,
					UNREAD_COUNT_MAX_BUCKETS,
				);
				const entry = {channelId, lastMessageId, unreadCount: count, unreadThrough: through};
				counted.set(channelId, entry);
				onEntry?.(entry);
			} catch (error) {
				Logger.warn({channelId: channelId.toString(), error}, 'Unread count failed; channel left out');
			}
		});
		return order.flatMap((channelId) => {
			const entry = counted.get(channelId);
			return entry ? [entry] : [];
		});
	}

	/**
	 * The route's counts (spec section 5.4): `countFor` under one overall deadline, `budgetMs`. Answers by then with the
	 * counts finished by then, in the order of `channelIds`; the channels not counted by then are left out, and no
	 * gateway call or count starts after it. Never rejects.
	 */
	async countForRequest(params: {
		userId: UserID;
		channelIds: ReadonlyArray<ChannelID>;
		markers: ReadonlyMap<ChannelID, MessageID | null>;
		nsfwAllowed: boolean;
		budgetMs: number;
	}): Promise<Array<UnreadCountEntry>> {
		const {budgetMs, ...request} = params;
		const counted = await withinBudget(
			budgetMs,
			async (signal, onEntry) => {
				await this.countFor({...request, signal, onEntry});
			},
			'Unread count request failed; the channels not counted yet are left out',
		);
		return [...new Set(params.channelIds)].flatMap((channelId) => {
			const entry = counted.get(channelId);
			return entry ? [entry] : [];
		});
	}

	/**
	 * READY's counts (spec section 6.4): of the session's read states, the unread rows (the channel's newest message is past
	 * the marker) that can be counted, at most `UNREAD_COUNT_MAX_CHANNELS` of them with the newest activity,
	 * authorised and counted. A row can be counted when it is not a thread, its channel belongs to one of the
	 * session's communities (`guildIds`), and neither the channel nor its community is muted by `guildSettings`;
	 * the rows that cannot are dropped before the newest are chosen, so they take no slot. Answers within `budgetMs`
	 * with the counts finished by then. Never rejects: an error leaves out its channel, or every channel.
	 */
	async countForSession(params: {
		userId: UserID;
		readStates: ReadonlyArray<ReadState>;
		guildIds: ReadonlyArray<GuildID>;
		guildSettings: ReadonlyArray<UserGuildSettings>;
		nsfwAllowed: boolean;
		budgetMs: number;
	}): Promise<Map<ChannelID, UnreadCountEntry>> {
		return withinBudget(
			params.budgetMs,
			(signal, onEntry) => this.countSessionRows(params, signal, onEntry),
			'Unread count for READY failed; READY goes without counts',
		);
	}

	private async countSessionRows(
		params: {
			userId: UserID;
			readStates: ReadonlyArray<ReadState>;
			guildIds: ReadonlyArray<GuildID>;
			guildSettings: ReadonlyArray<UserGuildSettings>;
			nsfwAllowed: boolean;
		},
		signal: AbortSignal,
		onEntry: (entry: UnreadCountEntry) => void,
	): Promise<void> {
		const memberOf = new Set(params.guildIds);
		const markers = new Map<ChannelID, MessageID | null>();
		const guildOfRow = new Map<ChannelID, GuildID>();
		for (const readState of params.readStates) {
			if (readState.isMarked && ((readState.flags ?? 0) & ReadStateFlags.IS_THREAD) !== 0) continue;
			// A row stamped with a community the session is not in (one the user left) can never be counted.
			if (readState.guildId !== null && !memberOf.has(readState.guildId)) continue;
			markers.set(readState.channelId, readState.lastMessageId);
			if (readState.guildId !== null) guildOfRow.set(readState.channelId, readState.guildId);
		}
		if (markers.size === 0) return;

		const states = await this.messages.getChannelStates([...markers.keys()]);
		if (signal.aborted) return;
		const muted = mutedBySettings(params.guildSettings, Date.now());
		const unread: Array<{channelId: ChannelID; newest: MessageID}> = [];
		for (const [channelId, marker] of markers) {
			const newest = states.get(channelId)?.last_message_id ?? null;
			if (newest === null || (marker !== null && newest <= marker)) continue;
			if (muted.channels.has(channelId)) continue;
			const guildId = guildOfRow.get(channelId);
			if (guildId !== undefined && muted.guilds.has(guildId)) continue;
			unread.push({channelId, newest});
		}
		unread.sort((a, b) => newestFirst(a.newest, b.newest));

		const chosen = await this.countableRows(unread, guildOfRow, memberOf, muted.guilds, signal);
		if (chosen.length === 0 || signal.aborted) return;

		await this.countFor({
			userId: params.userId,
			channelIds: chosen,
			markers,
			nsfwAllowed: params.nsfwAllowed,
			guildIds: memberOf,
			signal,
			onEntry,
		});
	}

	/**
	 * The first `UNREAD_COUNT_MAX_CHANNELS` rows of `unread` (newest first) that can be counted: the channel is a
	 * community channel, neither a category nor a thread, of a community in `memberOf` that `mutedGuilds` does not
	 * hold. A row stamped with its community needs no lookup; any other row's channel meta is loaded (from the
	 * in-process cache when it holds it), one window of rows at a time, until enough rows pass. A direct message, a
	 * channel of a community the user left, or a channel whose meta fails is dropped here, so it takes no slot.
	 */
	private async countableRows(
		unread: ReadonlyArray<{channelId: ChannelID}>,
		guildOfRow: ReadonlyMap<ChannelID, GuildID>,
		memberOf: ReadonlySet<GuildID>,
		mutedGuilds: ReadonlySet<GuildID>,
		signal: AbortSignal,
	): Promise<Array<ChannelID>> {
		const chosen: Array<ChannelID> = [];
		let start = 0;
		while (start < unread.length && chosen.length < UNREAD_COUNT_MAX_CHANNELS && !signal.aborted) {
			const window = unread.slice(start, start + UNREAD_COUNT_MAX_CHANNELS - chosen.length);
			start += window.length;
			const guildOf = new Map<ChannelID, GuildID | null>();
			await runConcurrently(window, META_CONCURRENCY, signal, async ({channelId}) => {
				const stamped = guildOfRow.get(channelId);
				if (stamped !== undefined) {
					guildOf.set(channelId, stamped);
					return;
				}
				try {
					const meta = await loadChannelMeta(channelId);
					const countable =
						meta !== null && meta.type !== ChannelTypes.GUILD_CATEGORY && !THREAD_CHANNEL_TYPES.has(meta.type);
					guildOf.set(channelId, countable ? meta.guildId : null);
				} catch {
					guildOf.set(channelId, null);
				}
			});
			for (const {channelId} of window) {
				const guildId = guildOf.get(channelId) ?? null;
				if (guildId !== null && memberOf.has(guildId) && !mutedGuilds.has(guildId)) chosen.push(channelId);
			}
		}
		return chosen;
	}

	/**
	 * The channels of `channelIds` the user may get a count for, each with the id after which its messages may be
	 * read: null when the user reads its whole history, else the last id before the community's message history
	 * cutoff. Never throws. Once `signal` is aborted no further lookup or gateway call starts, and the answer is
	 * empty (the caller counts nothing after that).
	 */
	private async authorise(
		userId: UserID,
		channelIds: Array<ChannelID>,
		knownGuildIds: ReadonlySet<GuildID> | undefined,
		nsfwAllowed: boolean,
		signal: AbortSignal | undefined,
	): Promise<Map<ChannelID, MessageID | null>> {
		const allowed = new Map<ChannelID, MessageID | null>();
		const guildOf = new Map<ChannelID, GuildID>();
		const typeOf = new Map<ChannelID, number>();
		await runConcurrently(channelIds, META_CONCURRENCY, signal, async (channelId) => {
			try {
				const meta = await loadChannelMeta(channelId);
				if (!meta || meta.guildId === null) return;
				if (meta.type === ChannelTypes.GUILD_CATEGORY || THREAD_CHANNEL_TYPES.has(meta.type)) return;
				guildOf.set(channelId, meta.guildId);
				typeOf.set(channelId, meta.type);
			} catch (error) {
				Logger.warn({channelId: channelId.toString(), error}, 'Unread count: channel meta failed');
			}
		});
		if (guildOf.size === 0 || signal?.aborted) return allowed;

		let memberOf: ReadonlySet<GuildID>;
		try {
			memberOf = knownGuildIds ?? new Set(await this.memberships.getUserGuildIds(userId));
		} catch (error) {
			Logger.warn({userId: userId.toString(), error}, 'Unread count: membership failed');
			return allowed;
		}

		if (signal?.aborted) return allowed;
		const guildIds = [...new Set(guildOf.values())].filter((guildId) => memberOf.has(guildId));
		const viewable = new Set<ChannelID>();
		await Promise.all(
			guildIds.map(async (guildId) => {
				const channels = await this.bounded(
					'viewable channels',
					guildId,
					this.gateway.getViewableChannels({guildId, userId}),
				);
				for (const channelId of channels ?? []) viewable.add(channelId);
			}),
		);
		const visible = channelIds.filter((channelId) => {
			const guildId = guildOf.get(channelId);
			return guildId !== undefined && memberOf.has(guildId) && viewable.has(channelId);
		});
		if (visible.length === 0 || signal?.aborted) return allowed;

		// Read Message History, per channel, from the gateway's in-memory permissions (what a message read asks).
		const readsHistory = new Map<ChannelID, boolean>();
		await runConcurrently(visible, META_CONCURRENCY, signal, async (channelId) => {
			const guildId = guildOf.get(channelId)!;
			const permissions = await this.bounded(
				'permissions',
				guildId,
				this.gateway.getUserPermissions({guildId, userId, channelId}),
			);
			if (permissions === null) return;
			if ((permissions & Permissions.VIEW_CHANNEL) !== Permissions.VIEW_CHANNEL) return;
			readsHistory.set(channelId, (permissions & READ_HISTORY) === READ_HISTORY);
		});

		if (signal?.aborted) return allowed;

		// The community, once per community, when a channel lacks Read Message History (its history cutoff) or the
		// user may not open age-restricted channels (its age restriction).
		const needGuild = new Set<GuildID>();
		for (const [channelId, reads] of readsHistory) {
			if (!reads || !nsfwAllowed) needGuild.add(guildOf.get(channelId)!);
		}
		const guilds = new Map<GuildID, GuildResponse | null>();
		await Promise.all(
			[...needGuild].map(async (guildId) => {
				guilds.set(guildId, await this.bounded('guild', guildId, this.gateway.getGuildData({guildId, userId})));
			}),
		);

		if (signal?.aborted) return allowed;
		const ageRestricted = nsfwAllowed
			? new Set<ChannelID>()
			: await this.ageRestricted(
					[...readsHistory.keys()].filter((channelId) => AGE_GATED_CHANNEL_TYPES.has(typeOf.get(channelId)!)),
					guildOf,
					guilds,
				);

		for (const channelId of visible) {
			const reads = readsHistory.get(channelId);
			if (reads === undefined || ageRestricted.has(channelId)) continue;
			if (reads) {
				allowed.set(channelId, null);
				continue;
			}
			const floor = historyFloor(guilds.get(guildOf.get(channelId)!)?.message_history_cutoff ?? null);
			if (floor !== undefined) allowed.set(channelId, floor);
		}
		return allowed;
	}

	/**
	 * Of `channelIds`, those a user who may not open age-restricted channels must not get a count for: age-restricted
	 * as a message read decides (the channel's setting, else its category's, else the community's), and those
	 * whose channel row or community could not be read.
	 */
	private async ageRestricted(
		channelIds: Array<ChannelID>,
		guildOf: ReadonlyMap<ChannelID, GuildID>,
		guilds: ReadonlyMap<GuildID, GuildResponse | null>,
	): Promise<Set<ChannelID>> {
		const restricted = new Set<ChannelID>(channelIds);
		if (channelIds.length === 0) return restricted;
		try {
			const rows = new Map<ChannelID, Channel>();
			for (const channel of await this.channels.listChannels(channelIds)) rows.set(channel.id, channel);
			const parentIds = [...rows.values()].flatMap((channel) =>
				channel.parentId !== null && !rows.has(channel.parentId) ? [channel.parentId] : [],
			);
			if (parentIds.length > 0) {
				for (const parent of await this.channels.listChannels([...new Set(parentIds)])) rows.set(parent.id, parent);
			}
			for (const channelId of channelIds) {
				const channel = rows.get(channelId);
				const guild = guilds.get(guildOf.get(channelId)!) ?? null;
				if (!channel || !guild) continue;
				const parent = channel.parentId !== null ? (rows.get(channel.parentId) ?? null) : null;
				// As `getGuildChannelAuth`: an age-restricted community restricts every channel in it.
				const guildView = guildResponseToContentWarningView(guild);
				const nsfw =
					guildView.nsfw ||
					computeEffectiveChannelNsfw(
						channelToContentWarningView(channel),
						parent ? channelToContentWarningView(parent) : null,
						guildView,
					);
				if (!nsfw) restricted.delete(channelId);
			}
		} catch (error) {
			Logger.warn({error}, 'Unread count: channel rows failed; age-gated channels left out');
		}
		return restricted;
	}

	/** A gateway answer, or null when the call fails or takes longer than `viewableTimeoutMs`. */
	private async bounded<T>(what: string, guildId: GuildID, call: Promise<T>): Promise<T | null> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), this.viewableTimeoutMs);
		});
		try {
			const answer = await Promise.race([call, timeout]);
			if (answer === 'timeout') {
				Logger.warn({guildId: guildId.toString()}, `Unread count: ${what} timed out`);
				return null;
			}
			return answer;
		} catch (error) {
			Logger.debug({guildId: guildId.toString(), error}, `Unread count: ${what} failed`);
			return null;
		} finally {
			clearTimeout(timer);
		}
	}
}

/**
 * The id after which a member without Read Message History may read, from the community's `message_history_cutoff`
 * (a message is readable when its time is at or after the cutoff): undefined when nothing is readable (no cutoff,
 * or one that does not parse), null when everything is (a cutoff before the first snowflake).
 */
function historyFloor(cutoff: string | null): MessageID | null | undefined {
	if (!cutoff) return undefined;
	const time = new Date(cutoff).getTime();
	if (!Number.isFinite(time)) return undefined;
	if (BigInt(time) <= FLUXER_EPOCH) return null;
	try {
		return (createSnowflakeFromTimestamp(time) - 1n) as MessageID;
	} catch {
		// Past the last snowflake time: nothing is readable yet.
		return undefined;
	}
}

/**
 * Runs `work` with a signal that is aborted after `budgetMs`, and answers then (or sooner, when `work` is done)
 * with the entries `work` reported by then. Never rejects: an error of `work` leaves out what it had not reported.
 */
async function withinBudget(
	budgetMs: number,
	work: (signal: AbortSignal, onEntry: (entry: UnreadCountEntry) => void) => Promise<void>,
	failure: string,
): Promise<Map<ChannelID, UnreadCountEntry>> {
	const counted = new Map<ChannelID, UnreadCountEntry>();
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const budget = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, budgetMs);
	});
	const running = work(controller.signal, (entry) => {
		if (!controller.signal.aborted) counted.set(entry.channelId, entry);
	}).catch((error) => {
		Logger.warn({error}, failure);
	});
	try {
		await Promise.race([running, budget]);
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
	// A copy: counts that finish after the budget do not change the answer.
	return new Map(counted);
}

/** Runs `task` over `items`, at most `limit` at a time; starts nothing new once `signal` is aborted. */
async function runConcurrently<T>(
	items: ReadonlyArray<T>,
	limit: number,
	signal: AbortSignal | undefined,
	task: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length && !signal?.aborted) {
			const item = items[next]!;
			next += 1;
			await task(item);
		}
	};
	await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
}

/** A mute holds while it has no end time or its end time is still ahead. */
function muteHolds(muted: boolean, config: MuteConfiguration | null, now: number): boolean {
	if (!muted) return false;
	const endTime = config?.endTime ?? null;
	return endTime === null || endTime.getTime() > now;
}

/** The guilds and the channels the user's loaded settings mute at `now`. */
function mutedBySettings(
	settings: ReadonlyArray<UserGuildSettings>,
	now: number,
): {guilds: Set<GuildID>; channels: Set<ChannelID>} {
	const guilds = new Set<GuildID>();
	const channels = new Set<ChannelID>();
	for (const guildSettings of settings) {
		if (muteHolds(guildSettings.muted, guildSettings.muteConfig, now)) guilds.add(guildSettings.guildId);
		for (const [channelId, override] of guildSettings.channelOverrides) {
			if (muteHolds(override.muted, override.muteConfig, now)) channels.add(channelId);
		}
	}
	return {guilds, channels};
}

/** Sort order for snowflakes, newest first. */
function newestFirst(a: MessageID, b: MessageID): number {
	if (a === b) return 0;
	return a > b ? -1 : 1;
}
