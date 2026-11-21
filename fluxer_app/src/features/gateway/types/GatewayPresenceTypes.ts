// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GatewayCustomStatusPayload} from '@app/features/user/state/CustomStatus';
import type {PresenceActivityResponse} from '@fluxer/schema/src/domains/user/PresenceActivitySchemas';
import type {UserPartial} from '@fluxer/schema/src/domains/user/UserResponseSchemas';

export interface PresenceRecord {
	readonly guild_id?: string | null;
	readonly user: UserPartial;
	readonly status?: string | null;
	readonly afk?: boolean;
	readonly mobile?: boolean;
	readonly custom_status?: GatewayCustomStatusPayload | null;
	/** Presence activities (at most one, "Playing <name>"); absent from older gateways. Not shown yet. */
	readonly activities?: ReadonlyArray<PresenceActivityResponse> | null;
}

export type Presence = PresenceRecord;
