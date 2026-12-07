// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, GuildID, MessageID, UserID} from '@app/api/BrandedTypes';
import type {MessageDataRepository} from '@app/api/channel/repositories/message/MessageDataRepository';
import {THREAD_CHANNEL_TYPES} from '@app/api/experiment/ChannelThreadsGate';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import {Logger} from '@app/api/Logger';
import {loadChannelMeta} from '@app/api/read_state/ReadStateChannelMeta';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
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

type CountingRepository = Pick<MessageDataRepository, 'countMessagesAfter'>;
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
	}): Promise<Array<UnreadCountEntry>> {
		const {userId, markers, signal} = params;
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
				counted.set(channelId, {channelId, lastMessageId, unreadCount: count, unreadThrough: through});
			} catch (error) {
				Logger.warn({channelId: channelId.toString(), error}, 'Unread count failed; channel left out');
			}
		});
		return allowed.flatMap((channelId) => {
			const entry = counted.get(channelId);
			return entry ? [entry] : [];
		});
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
