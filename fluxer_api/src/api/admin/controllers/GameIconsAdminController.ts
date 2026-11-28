// SPDX-License-Identifier: AGPL-3.0-or-later

import {AdminAuditReadActions} from '@app/api/admin/AdminAuditActions';
import {recordAdminRead, recordAdminWrite} from '@app/api/admin/AdminAuditRecorder';
import type {GameIconRow} from '@app/api/database/types/GameIconTypes';
import {GameIconBusyError} from '@app/api/game_icons/GameIconService';
import {requireAdminACL} from '@app/api/middleware/AdminMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {getGameIconService} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import {AdminRateLimitConfigs} from '@app/api/rate_limit_configs/AdminRateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {ServiceUnavailableError} from '@fluxer/errors/src/domains/core/ServiceUnavailableError';
import {
	AdminGameIconListResponse,
	AdminGameIconQuery,
	AdminGameIconRow,
	AdminGameIconUnblockResponse,
	SteamAppIdParam,
} from '@fluxer/schema/src/domains/user/GameIconSchemas';

/** Admins call these with an admin API key, or with the session token of a user who has admin:authenticate. */
const SECURITY: Array<'adminApiKey' | 'sessionToken'> = ['adminApiKey', 'sessionToken'];
/** A block waits up to 35 s for a running fetch of the app; when it never frees, the admin retries after this. */
const BUSY_RETRY_AFTER_S = 5;

function adminRow(row: GameIconRow): AdminGameIconRow {
	return {
		source: row.source,
		app_id: row.app_id.toString(),
		state: row.state,
		hash: row.hash,
		cover: row.cover_hash,
		checked_at: row.checked_at?.toISOString() ?? null,
		next_check_at: row.next_check_at?.toISOString() ?? null,
		failures: row.failures,
	};
}

function busyError(): ServiceUnavailableError {
	return new ServiceUnavailableError({
		data: {retry_after: BUSY_RETRY_AFTER_S},
		headers: {'Retry-After': String(BUSY_RETRY_AFTER_S)},
	});
}

/** The game icon table, the block and the unblock (spec 6.6). */
export function GameIconsAdminController(app: HonoApp) {
	app.get(
		'/admin/game-icons',
		RateLimitMiddleware(AdminRateLimitConfigs.ADMIN_LOOKUP),
		requireAdminACL(AdminACLs.ASSET_PURGE),
		Validator('query', AdminGameIconQuery),
		OpenAPI({
			operationId: 'list_admin_game_icons',
			summary: 'List game icons',
			description:
				'Lists the game icon table, one page at a time: one row per Steam app the instance has looked up, by app id, with its state (ok, none, failed or blocked), its stored icon, its stored cover picture (null when it has none) and when Steam is asked again. Rows hold no user. state filters to one state. limit is the page size (1-5000, default 1000); a page with fewer rows is the last. For the next page pass after: the app_id of the last row. Requires ASSET_PURGE permission.',
			responseSchema: AdminGameIconListResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {source, state, limit, after} = ctx.req.valid('query');
			const rows = await getGameIconService().list({
				state,
				limit,
				after: after === undefined ? null : BigInt(after),
			});
			await recordAdminRead(ctx, {
				targetType: 'game_icon',
				targetId: 0n,
				action: AdminAuditReadActions.LIST_GAME_ICONS,
				metadata: {
					source,
					...(state ? {state} : {}),
					...(after === undefined ? {} : {after: String(after)}),
					result_count: rows.length,
				},
			});
			return ctx.json(rows.map(adminRow) satisfies AdminGameIconListResponse);
		},
	);
	app.delete(
		'/admin/game-icons/steam/:app_id',
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.ASSET_PURGE),
		Validator('param', SteamAppIdParam),
		OpenAPI({
			operationId: 'block_admin_game_icon',
			summary: 'Block game icon',
			description: `Blocks a Steam app's icon and cover: its row becomes blocked (created if the app was never looked up), Steam is never asked about it again, and activities validated from now on carry no icon (and so no cover) for it. A fetch of the app that is running when the block arrives finishes first and the block then wins; when that fetch never lets go within 35 s, the answer is 503 SERVICE_UNAVAILABLE with Retry-After ${BUSY_RETRY_AFTER_S}. The stored icon and cover and their CDN copies are queued for deletion (each kept while another app's row uses the same image). Icon and cover URLs are served with a one-year cache lifetime and never change, so a viewer or a shared cache that already holds the image keeps it until it expires there; activities already published keep their icon until they change. Answers the blocked row. Creates audit log entry, whose previous_hash and previous_cover_hash are the icon and cover that were blocked (null when there was none). Requires ASSET_PURGE permission.`,
			responseSchema: AdminGameIconRow,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {app_id: appId} = ctx.req.valid('param');
			let row: GameIconRow;
			let previousHash: string | null;
			let previousCoverHash: string | null;
			try {
				({row, previousHash, previousCoverHash} = await getGameIconService().block(appId));
			} catch (error) {
				if (error instanceof GameIconBusyError) throw busyError();
				throw error;
			}
			await recordAdminWrite(ctx, {
				targetType: 'game_icon',
				targetId: BigInt(appId),
				action: 'block_game_icon',
				// The icon that was blocked; the string `null` when the row served none (never looked up, no
				// icon on Steam, failed, or blocked already).
				metadata: {
					source: row.source,
					previous_hash: previousHash ?? 'null',
					previous_cover_hash: previousCoverHash ?? 'null',
				},
			});
			return ctx.json(adminRow(row) satisfies AdminGameIconRow);
		},
	);
	app.post(
		'/admin/game-icons/steam/:app_id/unblock',
		RateLimitMiddleware(RateLimitConfigs.ADMIN_USER_MODIFY),
		requireAdminACL(AdminACLs.ASSET_PURGE),
		Validator('param', SteamAppIdParam),
		OpenAPI({
			operationId: 'unblock_admin_game_icon',
			summary: 'Unblock game icon',
			description: `Lifts the block on a Steam app's icon and cover: a blocked row is deleted, so the next activity that names the app looks its icon and cover up on Steam again, as for a game never seen. Answers unblocked: false, and changes nothing, when the app's row is not blocked (or does not exist). Waits for a running fetch like the block; 503 SERVICE_UNAVAILABLE with Retry-After ${BUSY_RETRY_AFTER_S} when it never lets go. Creates audit log entry. Requires ASSET_PURGE permission.`,
			responseSchema: AdminGameIconUnblockResponse,
			statusCode: 200,
			security: SECURITY,
			tags: 'Admin',
		}),
		async (ctx) => {
			const {app_id: appId} = ctx.req.valid('param');
			let unblocked: boolean;
			try {
				unblocked = await getGameIconService().unblock(appId);
			} catch (error) {
				if (error instanceof GameIconBusyError) throw busyError();
				throw error;
			}
			await recordAdminWrite(ctx, {
				targetType: 'game_icon',
				targetId: BigInt(appId),
				action: 'unblock_game_icon',
				metadata: {source: 'steam', unblocked},
			});
			return ctx.json({unblocked} satisfies AdminGameIconUnblockResponse);
		},
	);
}
