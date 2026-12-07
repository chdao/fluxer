// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, GuildID, MessageID, UserID} from '@app/api/BrandedTypes';
import type {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {THREAD_CHANNEL_TYPES} from '@app/api/experiment/ChannelThreadsGate';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import {Logger} from '@app/api/Logger';
import type {MuteConfiguration} from '@app/api/models/MuteConfiguration';
import type {ReadState} from '@app/api/models/ReadState';
import type {UserGuildSettings} from '@app/api/models/UserGuildSettings';
import {loadChannelMeta} from '@app/api/read_state/ReadStateChannelMeta';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import {ReadStateFlags} from '@fluxer/constants/src/ThreadConstants';
import {
	UNREAD_COUNT_CAP,
	UNREAD_COUNT_CONCURRENCY,
	UNREAD_COUNT_MAX_BUCKETS,
	UNREAD_COUNT_MAX_CHANNELS,
	UNREAD_COUNT_VIEWABLE_TIMEOUT_MS,
} from '@fluxer/constants/src/UnreadCountConstants';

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
type ViewableChannels = Pick<IGatewayService, 'getViewableChannels'>;
interface Memberships {
	getUserGuildIds(userId: UserID): Promise<Array<GuildID>>;
}

const META_CONCURRENCY = 16;

/**
 * Unread counts (spec §6.3): which channels a user may get a count for, and the counts. A channel passes when its
 * meta loads, it belongs to a community, it is neither a category nor a thread, the user is a member of that
 * community and the gateway lists it among the user's viewable channels. Every other channel is left out of the
 * answer without a reason, so an answer never says whether a channel exists.
 */
export class UnreadCountService {
	private readonly viewableTimeoutMs: number;

	constructor(
		private readonly messages: CountingRepository,
		private readonly gateway: ViewableChannels,
		private readonly memberships: Memberships,
		options: UnreadCountServiceOptions = {},
	) {
		this.viewableTimeoutMs = options.viewableTimeoutMs ?? UNREAD_COUNT_VIEWABLE_TIMEOUT_MS;
	}

	/**
	 * Authorises, then counts. `markers` gives the read marker of a channel; absent = no read state. `guildIds` is
	 * the user's membership when the caller has it, else it is loaded. Never throws for one channel: a channel that
	 * fails is left out. Once `signal` is aborted no new count starts; the counts already finished are returned.
	 * Entries come in the order of `channelIds`, each channel once, at most `UNREAD_COUNT_MAX_CHANNELS`.
	 */
	async countFor(params: {
		userId: UserID;
		channelIds: ReadonlyArray<ChannelID>;
		markers: ReadonlyMap<ChannelID, MessageID | null>;
		guildIds?: ReadonlySet<GuildID>;
		signal?: AbortSignal;
		/** Called with each entry as soon as it is counted, before the whole answer is ready. */
		onEntry?: (entry: UnreadCountEntry) => void;
	}): Promise<Array<UnreadCountEntry>> {
		const {userId, markers, signal, onEntry} = params;
		const channelIds = [...new Set(params.channelIds)].slice(0, UNREAD_COUNT_MAX_CHANNELS);
		if (channelIds.length === 0 || signal?.aborted) return [];

		const allowed = await this.authorise(userId, channelIds, params.guildIds);
		if (allowed.length === 0 || signal?.aborted) return [];

		const counted = new Map<ChannelID, UnreadCountEntry>();
		await runConcurrently(allowed, UNREAD_COUNT_CONCURRENCY, signal, async (channelId) => {
			const lastMessageId = markers.get(channelId) ?? null;
			try {
				const {count, through} = await this.messages.countMessagesAfter(
					channelId,
					lastMessageId,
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
		return allowed.flatMap((channelId) => {
			const entry = counted.get(channelId);
			return entry ? [entry] : [];
		});
	}

	/**
	 * READY's counts (spec §6.4): of the session's read states, the unread rows (the channel's newest message is past
	 * the marker) that are neither threads nor muted by `guildSettings`, at most `UNREAD_COUNT_MAX_CHANNELS` of them
	 * with the newest activity, authorised and counted. Answers within `budgetMs` with the counts finished by then.
	 * Never rejects: an error leaves out its channel, or every channel.
	 */
	async countForSession(params: {
		userId: UserID;
		readStates: ReadonlyArray<ReadState>;
		guildIds: ReadonlyArray<GuildID>;
		guildSettings: ReadonlyArray<UserGuildSettings>;
		budgetMs: number;
	}): Promise<Map<ChannelID, UnreadCountEntry>> {
		const counted = new Map<ChannelID, UnreadCountEntry>();
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const budget = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, params.budgetMs);
		});
		const work = this.countSessionRows(params, controller.signal, (entry) => {
			counted.set(entry.channelId, entry);
		}).catch((error) => {
			Logger.warn({error}, 'Unread count for READY failed; READY goes without counts');
		});
		try {
			await Promise.race([work, budget]);
		} finally {
			clearTimeout(timer);
			controller.abort();
		}
		// A copy: counts that finish after the budget do not change the answer.
		return new Map(counted);
	}

	private async countSessionRows(
		params: {
			userId: UserID;
			readStates: ReadonlyArray<ReadState>;
			guildIds: ReadonlyArray<GuildID>;
			guildSettings: ReadonlyArray<UserGuildSettings>;
		},
		signal: AbortSignal,
		onEntry: (entry: UnreadCountEntry) => void,
	): Promise<void> {
		const markers = new Map<ChannelID, MessageID | null>();
		const guildOfRow = new Map<ChannelID, GuildID>();
		for (const readState of params.readStates) {
			if (readState.isMarked && ((readState.flags ?? 0) & ReadStateFlags.IS_THREAD) !== 0) continue;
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
			unread.push({channelId, newest});
		}
		unread.sort((a, b) => newestFirst(a.newest, b.newest));

		const chosen = await this.withoutMutedGuilds(unread, muted.guilds, guildOfRow, signal);
		if (chosen.length === 0 || signal.aborted) return;

		await this.countFor({
			userId: params.userId,
			channelIds: chosen,
			markers,
			guildIds: new Set(params.guildIds),
			signal,
			onEntry,
		});
	}

	/**
	 * The first `UNREAD_COUNT_MAX_CHANNELS` channels of `unread` (newest first) outside the muted guilds. A channel's
	 * guild comes from its read state when stamped there, else from its meta (only looked up when a guild is muted);
	 * a channel whose meta fails is kept, and authorisation then leaves it out.
	 */
	private async withoutMutedGuilds(
		unread: ReadonlyArray<{channelId: ChannelID}>,
		mutedGuilds: ReadonlySet<GuildID>,
		guildOfRow: ReadonlyMap<ChannelID, GuildID>,
		signal: AbortSignal,
	): Promise<Array<ChannelID>> {
		if (mutedGuilds.size === 0) {
			return unread.slice(0, UNREAD_COUNT_MAX_CHANNELS).map((row) => row.channelId);
		}
		const chosen: Array<ChannelID> = [];
		let start = 0;
		while (start < unread.length && chosen.length < UNREAD_COUNT_MAX_CHANNELS && !signal.aborted) {
			const window = unread.slice(start, start + UNREAD_COUNT_MAX_CHANNELS - chosen.length);
			start += window.length;
			const guildOf = new Map<ChannelID, GuildID | null>();
			await runConcurrently(window, META_CONCURRENCY, signal, async ({channelId}) => {
				const known = guildOfRow.get(channelId);
				if (known !== undefined) {
					guildOf.set(channelId, known);
					return;
				}
				try {
					guildOf.set(channelId, (await loadChannelMeta(channelId))?.guildId ?? null);
				} catch {
					guildOf.set(channelId, null);
				}
			});
			for (const {channelId} of window) {
				const guildId = guildOf.get(channelId) ?? null;
				if (guildId === null || !mutedGuilds.has(guildId)) chosen.push(channelId);
			}
		}
		return chosen;
	}

	/** The channels of `channelIds` the user may get a count for, in their order. Never throws. */
	private async authorise(
		userId: UserID,
		channelIds: Array<ChannelID>,
		knownGuildIds: ReadonlySet<GuildID> | undefined,
	): Promise<Array<ChannelID>> {
		const guildOf = new Map<ChannelID, GuildID>();
		await runConcurrently(channelIds, META_CONCURRENCY, undefined, async (channelId) => {
			try {
				const meta = await loadChannelMeta(channelId);
				if (!meta || meta.guildId === null) return;
				if (meta.type === ChannelTypes.GUILD_CATEGORY || THREAD_CHANNEL_TYPES.has(meta.type)) return;
				guildOf.set(channelId, meta.guildId);
			} catch (error) {
				Logger.warn({channelId: channelId.toString(), error}, 'Unread count: channel meta failed');
			}
		});
		if (guildOf.size === 0) return [];

		let memberOf: ReadonlySet<GuildID>;
		try {
			memberOf = knownGuildIds ?? new Set(await this.memberships.getUserGuildIds(userId));
		} catch (error) {
			Logger.warn({userId: userId.toString(), error}, 'Unread count: membership failed');
			return [];
		}

		const guildIds = [...new Set(guildOf.values())].filter((guildId) => memberOf.has(guildId));
		const viewable = new Set<ChannelID>();
		await Promise.all(
			guildIds.map(async (guildId) => {
				const channels = await this.viewableChannels(guildId, userId);
				for (const channelId of channels) viewable.add(channelId);
			}),
		);

		return channelIds.filter((channelId) => {
			const guildId = guildOf.get(channelId);
			return guildId !== undefined && memberOf.has(guildId) && viewable.has(channelId);
		});
	}

	/** The gateway's viewable channels of one guild, or none when the call fails or takes too long. */
	private async viewableChannels(guildId: GuildID, userId: UserID): Promise<Array<ChannelID>> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), this.viewableTimeoutMs);
		});
		try {
			const answer = await Promise.race([this.gateway.getViewableChannels({guildId, userId}), timeout]);
			if (answer === 'timeout') {
				Logger.warn({guildId: guildId.toString()}, 'Unread count: viewable channels timed out');
				return [];
			}
			return answer;
		} catch (error) {
			Logger.debug({guildId: guildId.toString(), error}, 'Unread count: viewable channels failed');
			return [];
		} finally {
			clearTimeout(timer);
		}
	}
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
