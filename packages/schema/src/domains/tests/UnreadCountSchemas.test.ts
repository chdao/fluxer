// SPDX-License-Identifier: AGPL-3.0-or-later

// The schema modules import each other in a cycle that only resolves when channels load first.
import '@fluxer/schema/src/domains/channel/ChannelSchemas';
import {UNREAD_COUNT_CAP, UNREAD_COUNT_MAX_CHANNELS} from '@fluxer/constants/src/UnreadCountConstants';
import {UnreadCountsRequest, UnreadCountsResponse} from '@fluxer/schema/src/domains/channel/ChannelRequestSchemas';
import {ReadStateResponse} from '@fluxer/schema/src/domains/gateway/GatewaySchemas';
import {InstanceFeaturesSchema} from '@fluxer/schema/src/domains/instance/InstanceSchemas';
import {RpcRequest, RpcResponseSessionData} from '@fluxer/schema/src/domains/rpc/RpcSchemas';
import {describe, expect, it} from 'vitest';

const BASE_READ_STATE = {
	id: '1500000000000000001',
	mention_count: 0,
	last_message_id: '1500000000000000100',
	last_pin_timestamp: null,
};

function ids(count: number): Array<string> {
	return Array.from({length: count}, (_, i) => (1500000000000000000n + BigInt(i)).toString());
}

describe('unread counts schemas', () => {
	it('read_state_schema_accepts_the_new_keys_and_their_absence', () => {
		expect(ReadStateResponse.safeParse(BASE_READ_STATE).success).toBe(true);
		const counted = {...BASE_READ_STATE, unread_count: 7, unread_through: '1500000000000000107'};
		expect(ReadStateResponse.parse(counted)).toMatchObject({unread_count: 7, unread_through: '1500000000000000107'});
		expect(ReadStateResponse.safeParse({...counted, unread_count: 0}).success).toBe(true);
		expect(ReadStateResponse.safeParse({...counted, unread_count: UNREAD_COUNT_CAP}).success).toBe(true);
		expect(ReadStateResponse.safeParse({...counted, unread_count: UNREAD_COUNT_CAP + 1}).success).toBe(false);
		expect(ReadStateResponse.safeParse({...counted, unread_count: -1}).success).toBe(false);
		expect(ReadStateResponse.safeParse({...counted, unread_through: 'nope'}).success).toBe(false);
		// The session RPC's copy of the read state, which READY's rows come from.
		const session = RpcResponseSessionData.shape.read_states.element;
		expect(session.safeParse(BASE_READ_STATE).success).toBe(true);
		expect(session.parse(counted)).toMatchObject({unread_count: 7, unread_through: '1500000000000000107'});
	});

	it('unread_counts_request_refuses_0_and_101_ids', () => {
		expect(UnreadCountsRequest.safeParse({channel_ids: []}).success).toBe(false);
		expect(UnreadCountsRequest.safeParse({channel_ids: ids(1)}).success).toBe(true);
		expect(UnreadCountsRequest.safeParse({channel_ids: ids(UNREAD_COUNT_MAX_CHANNELS)}).success).toBe(true);
		expect(UnreadCountsRequest.safeParse({channel_ids: ids(UNREAD_COUNT_MAX_CHANNELS + 1)}).success).toBe(false);
		expect(UnreadCountsRequest.safeParse({channel_ids: ['not-a-snowflake']}).success).toBe(false);
		expect(UnreadCountsRequest.safeParse({}).success).toBe(false);
	});

	it('unread_counts_response_takes_nulls_and_bounds_the_count', () => {
		const row = {
			channel_id: '1500000000000000001',
			last_message_id: null,
			unread_count: UNREAD_COUNT_CAP,
			unread_through: null,
		};
		expect(UnreadCountsResponse.safeParse({unread_counts: []}).success).toBe(true);
		expect(UnreadCountsResponse.safeParse({unread_counts: [row]}).success).toBe(true);
		expect(
			UnreadCountsResponse.safeParse({
				unread_counts: [{...row, last_message_id: '1500000000000000100', unread_through: '1500000000000000110'}],
			}).success,
		).toBe(true);
		expect(UnreadCountsResponse.safeParse({unread_counts: [{...row, unread_count: 101}]}).success).toBe(false);
	});

	it('rpc_session_request_keeps_unread_counts_capable', () => {
		const request = RpcRequest.parse({type: 'session', token: 't', version: 1, unread_counts_capable: true});
		expect(request).toMatchObject({unread_counts_capable: true});
	});

	it('discovery_features_know_unread_counts', () => {
		expect(InstanceFeaturesSchema.pick({unread_counts: true}).strict().parse({unread_counts: true})).toEqual({
			unread_counts: true,
		});
	});
});
