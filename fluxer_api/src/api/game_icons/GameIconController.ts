// SPDX-License-Identifier: AGPL-3.0-or-later

import {userMayUseGameIcons} from '@app/api/game_icons/GameIconAvailability';
import {DefaultUserOnly, LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {getGameIconService} from '@app/api/middleware/ServiceSingletons';
import {UserRateLimitConfigs} from '@app/api/rate_limit_configs/UserRateLimitConfig';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {OwnGameIconLookupRequest, OwnGameIconResponse} from '@fluxer/schema/src/domains/user/GameIconSchemas';
import {createMiddleware} from 'hono/factory';

/**
 * With `feature_game_icons` at 0 for the caller (or for everyone), the route answers exactly as an unknown route
 * does (plan Decision 11), before the body is even read.
 */
const GameIconsForCaller = createMiddleware<HonoEnv>(async (ctx, next) => {
	if (!userMayUseGameIcons(ctx.get('user'))) return ctx.notFound();
	return next();
});

/**
 * The caller's own game icon lookup (spec 6.7). A POST with the id in the body (amended 2026-11-28): an id in the
 * path would sit next to the caller's address in every edge access log.
 */
export function GameIconController(app: HonoApp) {
	app.post(
		'/game-icons/steam/lookup',
		RateLimitMiddleware(UserRateLimitConfigs.GAME_ICON_LOOKUP),
		LoginRequired,
		DefaultUserOnly,
		GameIconsForCaller,
		Validator('json', OwnGameIconLookupRequest),
		OpenAPI({
			operationId: 'lookup_own_game_icon',
			summary: 'Get a Steam game icon',
			description:
				"The stored icon of a Steam app, for the caller's own activity: a user never receives their own presence, so this is how a client learns the icon the server put on its activity. It answers from what is stored and never asks Steam; null means no icon is stored for any reason (not yet fetched, no icon on Steam, a failed fetch, or blocked by the admin), so ask again once about 10 s after a null if the activity was just sent. The id goes in the JSON body as an integer (1-4294967295; a string or a float is 400), never in the URL, so it stays out of access logs. 404 NOT_FOUND, as for an unknown route, when game icons are off for the caller (read features.game_icons in /.well-known/fluxer). The icon is at {media}/game-icons/steam/{hash}.webp.",
			requestSchema: OwnGameIconLookupRequest,
			responseSchema: OwnGameIconResponse,
			statusCode: 200,
			security: ['sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const {app_id: appId} = ctx.req.valid('json');
			return ctx.json({icon: await getGameIconService().lookupStored(appId)} satisfies OwnGameIconResponse);
		},
	);
}
