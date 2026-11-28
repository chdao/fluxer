// SPDX-License-Identifier: AGPL-3.0-or-later

import type {AdminAuditCoverageCase} from '@app/api/admin/tests/audit_coverage/AdminAuditCoverage';
import {iconRow} from '@app/api/game_icons/tests/GameIconServiceKit';
import {getGameIconRepository} from '@app/api/middleware/ServiceSingletons';

/** An app id no test asks Steam for: the block makes no Steam request whatever the id. */
const AUDIT_APP_ID = 4_000_000_001;

export const GameIconsAdminAuditCases: ReadonlyArray<AdminAuditCoverageCase> = [
	{
		method: 'GET',
		route: '/admin/game-icons',
		async prepare() {
			await getGameIconRepository().upsert(iconRow(BigInt(AUDIT_APP_ID), {state: 'none', hash: null}));
			return {
				request: {path: '/admin/game-icons?state=none'},
				expected: {
					action: 'list_game_icons',
					targetType: 'game_icon',
					targetId: '0',
					metadata: {source: 'steam', state: 'none', result_count: '1'},
				},
			};
		},
	},
	{
		method: 'DELETE',
		route: '/admin/game-icons/steam/:app_id',
		async prepare() {
			return {
				request: {path: `/admin/game-icons/steam/${AUDIT_APP_ID}`},
				expected: {
					action: 'block_game_icon',
					targetType: 'game_icon',
					targetId: String(AUDIT_APP_ID),
					// Never looked up: no icon was blocked.
					metadata: {source: 'steam', previous_hash: 'null', previous_cover_hash: 'null'},
				},
			};
		},
	},
	{
		method: 'POST',
		route: '/admin/game-icons/steam/:app_id/unblock',
		async prepare() {
			await getGameIconRepository().upsert(
				iconRow(BigInt(AUDIT_APP_ID), {state: 'blocked', hash: null, next_check_at: null}),
			);
			return {
				request: {path: `/admin/game-icons/steam/${AUDIT_APP_ID}/unblock`},
				expected: {
					action: 'unblock_game_icon',
					targetType: 'game_icon',
					targetId: String(AUDIT_APP_ID),
					metadata: {source: 'steam', unblocked: 'true'},
				},
			};
		},
	},
];
