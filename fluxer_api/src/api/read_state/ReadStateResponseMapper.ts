// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ReadState} from '@app/api/models/ReadState';
import type {UnreadCountEntry} from '@app/api/read_state/UnreadCountService';
import type {ReadStateResponse} from '@fluxer/schema/src/domains/gateway/GatewaySchemas';

/** Maps a read state. With `unread`, its count (READY, sessions with unread counts); without it, today's output. */
export function mapReadStateResponse(readState: ReadState, unread?: UnreadCountEntry): ReadStateResponse {
	return {
		id: readState.channelId.toString(),
		mention_count: readState.mentionCount,
		last_message_id: readState.lastMessageId?.toString() ?? null,
		last_pin_timestamp: readState.lastPinTimestamp?.toISOString() ?? null,
		version: readState.version.toString(),
		...(readState.isMarked ? {flags: readState.flags ?? 0} : {}),
		...(unread
			? {
					unread_count: unread.unreadCount,
					...(unread.unreadThrough !== null ? {unread_through: unread.unreadThrough.toString()} : {}),
				}
			: {}),
	};
}
