// SPDX-License-Identifier: AGPL-3.0-or-later

import {deleteBlocklistS3Object} from '@app/api/blocklist/BlocklistS3';
import {describe, expect, it} from 'vitest';

function recordingStorage() {
	const calls: Array<[string, string]> = [];
	return {
		calls,
		storage: {
			async deleteObject(bucket: string, key: string): Promise<void> {
				calls.push([bucket, key]);
			},
		},
	};
}

describe('deleteBlocklistS3Object', () => {
	it('does nothing when no bucket is configured', async () => {
		const {calls, storage} = recordingStorage();
		await deleteBlocklistS3Object(storage, 'blocklists/feed-urls.txt', '');
		expect(calls).toEqual([]);
	});

	it('deletes from the configured bucket', async () => {
		const {calls, storage} = recordingStorage();
		await deleteBlocklistS3Object(storage, 'blocklists/feed-urls.txt', 'feeds');
		expect(calls).toEqual([['feeds', 'blocklists/feed-urls.txt']]);
	});
});
