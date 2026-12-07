// SPDX-License-Identifier: AGPL-3.0-or-later

import {DefaultUserOnly, LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import {readStateCapable} from '@app/api/read_state/ReadStateChannelMeta';
import {userMayGetUnreadCounts} from '@app/api/read_state/UnreadCountAvailability';
import type {HonoEnv} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {
	ReadStateAckBulkRequest,
	ReadStateAckRequest,
	ReadStateAckResponse,
	UnreadCountsRequest,
	UnreadCountsResponse,
} from '@fluxer/schema/src/domains/channel/ChannelRequestSchemas';
import type {Hono} from 'hono';
import {createMiddleware} from 'hono/factory';

/**
 * With `feature_unread_counts` at 0 for the caller (or for everyone), the route answers exactly as an unknown route
 * does, before the body is read.
 */
const UnreadCountsForCaller = createMiddleware<HonoEnv>(async (ctx, next) => {
	if (!userMayGetUnreadCounts(ctx.get('user'))) return ctx.notFound();
	return next();
});

export function ReadStateController(app: Hono<HonoEnv>): void {
	app.post(
		'/read-states/ack',
		RateLimitMiddleware(RateLimitConfigs.READ_STATE_ACK_BULK),
		LoginRequired,
		DefaultUserOnly,
		OpenAPI({
			operationId: 'ack_read_states',
			summary: 'Acknowledge read states',
			description:
				'Applies one or more read-state acknowledgements and returns the authoritative read states after the write.',
			responseSchema: ReadStateAckResponse,
			statusCode: 200,
			security: ['bearerToken', 'sessionToken'],
			tags: ['Read States'],
		}),
		Validator('json', ReadStateAckRequest),
		async (ctx) => {
			return ctx.json(
				await ctx.get('readStateRequestService').ackReadStates({
					userId: ctx.get('user').id,
					data: ctx.req.valid('json'),
					capable: readStateCapable(ctx),
				}),
			);
		},
	);
	app.post(
		'/read-states/ack-bulk',
		RateLimitMiddleware(RateLimitConfigs.READ_STATE_ACK_BULK),
		LoginRequired,
		DefaultUserOnly,
		OpenAPI({
			operationId: 'ack_bulk_messages',
			summary: 'Mark channels as read',
			description: 'Marks multiple channels as read for the authenticated user in bulk.',
			responseSchema: null,
			statusCode: 204,
			security: ['bearerToken', 'sessionToken'],
			tags: ['Read States'],
		}),
		Validator('json', ReadStateAckBulkRequest),
		async (ctx) => {
			await ctx.get('readStateRequestService').bulkAckMessages({
				userId: ctx.get('user').id,
				data: ctx.req.valid('json'),
				capable: readStateCapable(ctx),
			});
			return ctx.body(null, 204);
		},
	);
	app.post(
		'/read-states/unread-counts',
		RateLimitMiddleware(RateLimitConfigs.READ_STATE_UNREAD_COUNTS),
		LoginRequired,
		DefaultUserOnly,
		UnreadCountsForCaller,
		OpenAPI({
			operationId: 'get_unread_counts',
			summary: 'Get unread message counts',
			description:
				'Counts, for each requested community channel, the messages newer than the read marker of the authenticated user, capped at 100. A channel the user cannot view or read the history of, an age-restricted channel the user may not open, a direct message, a thread or an unknown ID is left out of the answer. Without Read Message History but with a message history cutoff on the community, only messages from the cutoff on are counted. Nothing is written. 404 NOT_FOUND, as for an unknown route, when unread counts are off for the caller (read features.unread_counts in /.well-known/fluxer).',
			responseSchema: UnreadCountsResponse,
			statusCode: 200,
			security: ['bearerToken', 'sessionToken'],
			tags: ['Read States'],
		}),
		Validator('json', UnreadCountsRequest),
		async (ctx) => {
			return ctx.json(
				await ctx.get('readStateRequestService').unreadCounts({
					user: ctx.get('user'),
					data: ctx.req.valid('json'),
				}),
			);
		},
	);
}
