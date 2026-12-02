// SPDX-License-Identifier: AGPL-3.0-or-later

import {parseGuildTagJob} from '@app/api/guild_tag/GuildTagJobs';
import {getGuildTagService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

/**
 * Community tag clearing jobs (charles/fluxer-native#1530): a community removed its tag or was deleted (`tag_gone`,
 * a walk over its wearer index), a wearer left it (`wearer_left`), or it edited what its wearers show (`tag_edit`, a
 * walk that sends each wearer their own updates and clears nothing). Idempotent. The log line names the kind and the
 * counts only, never the user or the community: a `wearer_left` job pairs the two.
 */
const clearGuildTagWearers: WorkerTaskHandler = async (payload, helpers) => {
	const job = parseGuildTagJob(payload);
	const result = await getGuildTagService().runJob(job);
	helpers.logger.info({kind: job.kind, ...result}, 'Cleared community tag wearers');
};

export default clearGuildTagWearers;
