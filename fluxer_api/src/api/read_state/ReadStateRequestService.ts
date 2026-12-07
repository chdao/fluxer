// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, MessageID, UserID} from '@app/api/BrandedTypes';
import {createChannelID, createMessageID} from '@app/api/BrandedTypes';
import type {User} from '@app/api/models/User';
import {mapReadStateResponse} from '@app/api/read_state/ReadStateResponseMapper';
import type {ReadStateService} from '@app/api/read_state/ReadStateService';
import type {UnreadCountService} from '@app/api/read_state/UnreadCountService';
import {canUserAccessNsfwContent} from '@app/api/utils/AgeUtils';
import {UNREAD_COUNT_MAX_CHANNELS, UNREAD_COUNT_REQUEST_BUDGET_MS} from '@fluxer/constants/src/UnreadCountConstants';
import type {
	ReadStateAckBulkRequest,
	ReadStateAckRequest,
	ReadStateAckResponse,
	UnreadCountsRequest,
	UnreadCountsResponse,
} from '@fluxer/schema/src/domains/channel/ChannelRequestSchemas';

interface ReadStateAckBulkParams {
	userId: UserID;
	data: ReadStateAckBulkRequest;
	capable?: boolean;
}

interface ReadStateAckParams {
	userId: UserID;
	data: ReadStateAckRequest;
	capable?: boolean;
}

interface UnreadCountsParams {
	user: User;
	data: UnreadCountsRequest;
}

export class ReadStateRequestService {
	constructor(
		private readStateService: ReadStateService,
		private unreadCountService: Pick<UnreadCountService, 'countForRequest'>,
	) {}

	/**
	 * Unread counts (spec section 5.4): the read marker of each asked channel comes from the user's read states; a channel
	 * the user may not get a count for is left out of the answer without a reason, and so is one not counted within
	 * `UNREAD_COUNT_REQUEST_BUDGET_MS`. Reads only.
	 */
	async unreadCounts({user, data}: UnreadCountsParams): Promise<UnreadCountsResponse> {
		const userId = user.id;
		const channelIds = [...new Set(data.channel_ids.map((channelId) => createChannelID(channelId)))].slice(
			0,
			UNREAD_COUNT_MAX_CHANNELS,
		);
		const readStates = await this.readStateService.getReadStatesForChannels(userId, channelIds);
		const markers = new Map<ChannelID, MessageID | null>(
			readStates.map((readState) => [readState.channelId, readState.lastMessageId]),
		);
		const entries = await this.unreadCountService.countForRequest({
			userId,
			channelIds,
			markers,
			nsfwAllowed: canUserAccessNsfwContent(user),
			budgetMs: UNREAD_COUNT_REQUEST_BUDGET_MS,
		});
		return {
			unread_counts: entries.map((entry) => ({
				channel_id: entry.channelId.toString(),
				last_message_id: entry.lastMessageId?.toString() ?? null,
				unread_count: entry.unreadCount,
				unread_through: entry.unreadThrough?.toString() ?? null,
			})),
		};
	}

	async bulkAckMessages({userId, data, capable}: ReadStateAckBulkParams): Promise<void> {
		await this.readStateService.bulkAckMessages({
			userId,
			capable,
			readStates: data.read_states.map((readState) => ({
				channelId: createChannelID(readState.channel_id),
				messageId: createMessageID(readState.message_id),
			})),
		});
	}

	async ackReadStates({userId, data, capable}: ReadStateAckParams): Promise<ReadStateAckResponse> {
		const readStates = await this.readStateService.ackReadStates({
			userId,
			capable,
			readStates: data.read_states.map((readState) => ({
				channelId: createChannelID(readState.channel_id),
				messageId: createMessageID(readState.message_id),
				mentionCount: readState.mention_count,
				manual: readState.manual,
			})),
		});
		return {
			read_states: readStates.map((readState) => mapReadStateResponse(readState)),
		};
	}
}
