// SPDX-License-Identifier: AGPL-3.0-or-later

import {ThreadDeletionService} from '@app/api/channel/services/thread/ThreadDeletionService';
import {kvMessageRetentionAuditWindow} from '@app/api/message_retention/MessageRetentionAuditWindow';
import {messageRetentionIndex} from '@app/api/message_retention/MessageRetentionIndex';
import {
	kvMessageRetentionLock,
	kvThreadCursors,
	type MessageRetentionDeps,
	MessageRetentionService,
} from '@app/api/message_retention/MessageRetentionService';
import {getKVThreadAutoArchiveQueue} from '@app/api/middleware/ServiceSingletons';
import {getWorkerDependencies} from '@app/api/worker/WorkerContext';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/** The job's service on the worker's dependencies; `overrides` lets a test set the clock or wrap the gateway. */
export function createMessageRetentionService(overrides: Partial<MessageRetentionDeps> = {}): MessageRetentionService {
	return new MessageRetentionService({...workerRetentionDeps(), ...overrides});
}

function workerRetentionDeps(): MessageRetentionDeps {
	const deps = getWorkerDependencies();
	const threads = new ThreadDeletionService({
		channelRepository: deps.channelRepository,
		cacheService: deps.cacheService,
		purgeChannelAttachments: (channel) => deps.channelService.attachments.purgeChannelAttachments(channel.id),
		archiveQueue: getKVThreadAutoArchiveQueue(),
		gatewayService: deps.gatewayService,
		guildAuditLogService: deps.guildAuditLogService,
	});
	return {
		clock: Date.now,
		index: messageRetentionIndex,
		guilds: deps.guildRepository,
		channels: deps.channelRepository,
		storage: deps.storageService,
		purgeQueue: deps.purgeQueue,
		gateway: deps.gatewayService,
		workerService: deps.workerService,
		auditLog: deps.guildAuditLogService,
		threads,
		lock: kvMessageRetentionLock(deps.kvClient),
		threadCursors: kvThreadCursors(deps.kvClient),
		auditWindow: kvMessageRetentionAuditWindow(deps.kvClient),
	};
}

/**
 * The message retention cron (charles/fluxer-native#1589), every 5 minutes: deletes messages older than their
 * channel's retention, within per-run budgets. Logs counts only, never ids of users or message content.
 */
const applyMessageRetention: WorkerTaskHandler = async (_payload, helpers) => {
	const result = await createMessageRetentionService().run();
	if (!result.ran) {
		helpers.logger.debug('Message retention skipped: another run holds the lock');
		return;
	}
	if (result.messagesDeleted > 0 || result.threadsDeleted > 0 || result.guildsDropped > 0 || result.stoppedEarly) {
		helpers.logger.info(
			{
				stoppedEarly: result.stoppedEarly ?? null,
				guilds: result.guilds,
				messagesDeleted: result.messagesDeleted,
				threadsDeleted: result.threadsDeleted,
				guildsDropped: result.guildsDropped,
			},
			'Applied message retention',
		);
	}
};

export default applyMessageRetention;
