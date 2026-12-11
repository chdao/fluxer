// SPDX-License-Identifier: AGPL-3.0-or-later

import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';

/**
 * Message retention (charles/fluxer-native#1589): a community, and each of its channels, may have messages deleted
 * once they are older than a set age. Design: `.forgejo/DESIGN-message-retention.md`.
 *
 * `message_retention_seconds` on a guild is `null` (off) or one of these; on a channel it is `null` (use the
 * community's), `0` (off here) or one of these.
 */
export const MESSAGE_RETENTION_DURATIONS_SECONDS: ReadonlyArray<number> = Object.freeze([
	86_400, // 1 day
	604_800, // 1 week
	2_592_000, // 30 days
	7_776_000, // 90 days
	15_552_000, // 180 days
	31_536_000, // 365 days
]);

/** A channel's value that turns retention off there, whatever the community's. */
export const MESSAGE_RETENTION_CHANNEL_OFF = 0;

export function isMessageRetentionDuration(value: number): boolean {
	return MESSAGE_RETENTION_DURATIONS_SECONDS.includes(value);
}

/** The channel types that carry the setting: the community channels that hold messages or threads. */
export const MESSAGE_RETENTION_CHANNEL_TYPES: ReadonlySet<number> = new Set<number>([
	ChannelTypes.GUILD_TEXT,
	ChannelTypes.GUILD_ANNOUNCEMENT,
	ChannelTypes.GUILD_VOICE,
	ChannelTypes.GUILD_STAGE_VOICE,
	ChannelTypes.GUILD_FORUM,
	ChannelTypes.GUILD_MEDIA,
]);

/**
 * A channel's effective retention in seconds, or `null` when off: the channel's own value when set (`0` = off), else
 * the community's (`null` = off). Threads and forum posts use their parent channel's.
 */
export function effectiveMessageRetentionSeconds(
	channelValue: number | null | undefined,
	guildValue: number | null | undefined,
): number | null {
	if (channelValue != null) {
		return channelValue === MESSAGE_RETENTION_CHANNEL_OFF ? null : channelValue;
	}
	return guildValue != null && guildValue > 0 ? guildValue : null;
}

/** Per-run budgets of the retention job, so a run never hammers the database. */
export interface MessageRetentionLimits {
	readonly pageSize: number;
	readonly maxPagesPerChannel: number;
	readonly maxDeletesPerChannel: number;
	readonly maxDeletesPerRun: number;
	readonly maxThreadDeletesPerRun: number;
	readonly maxThreadsPerGuild: number;
	readonly maxReadsPerRun: number;
	readonly maxBucketsPerScan: number;
	readonly maxRunMs: number;
}

export const MESSAGE_RETENTION_LIMITS: MessageRetentionLimits = Object.freeze({
	/** Messages read per page and deleted per batch (the bulk delete's own batch size). */
	pageSize: 100,
	/** Pages read from one channel or thread per run. */
	maxPagesPerChannel: 5,
	/** Messages deleted from one channel or thread per run. */
	maxDeletesPerChannel: 300,
	/** Messages deleted per run, every community together. */
	maxDeletesPerRun: 1000,
	/** Whole threads (and forum posts) deleted per run. */
	maxThreadDeletesPerRun: 20,
	/** Threads looked at per community per run. */
	maxThreadsPerGuild: 50,
	/** Database reads per run (index pages, message pages, re-checks, thread pages), every community together. */
	maxReadsPerRun: 3000,
	/** Message buckets (10 days each) one page may read, always between the cursor and the cutoff. */
	maxBucketsPerScan: 40,
	/** A run stops starting new work after this long, well under the 10-minute lock and the 5-minute interval. */
	maxRunMs: 240_000,
});
