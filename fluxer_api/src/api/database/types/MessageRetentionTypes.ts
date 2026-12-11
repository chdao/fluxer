// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';

/**
 * `message_retention_guilds`, `PRIMARY KEY ((bucket), guild_id)`: the communities that have set a message retention
 * value, on the community or on one of its channels (charles/fluxer-native#1589). One partition (`bucket` is always 0):
 * the retention job reads it whole each run instead of walking every community. Written by the guild and channel
 * PATCH after their row; the job drops a community that no longer has any value.
 */
export interface MessageRetentionGuildRow {
	bucket: number;
	guild_id: GuildID;
}

export const MESSAGE_RETENTION_GUILD_COLUMNS = ['bucket', 'guild_id'] as const satisfies ReadonlyArray<
	keyof MessageRetentionGuildRow
>;
