// SPDX-License-Identifier: AGPL-3.0-or-later

import base from '../tsconfigs/vitest.base.mts';

export default {
	...base,
	test: {...base.test, include: ['src/**/*.test.ts']},
};
