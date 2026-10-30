// SPDX-License-Identifier: AGPL-3.0-or-later

import {Logger} from '@app/features/platform/utils/AppLogger';
import {makePersistent} from '@app/features/platform/utils/MobXPersistence';
import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import {makeAutoObservable} from 'mobx';

const logger = new Logger('SoundboardListenerPrefs');

class SoundboardListenerPrefs {
	localMutes: Record<string, boolean> = {};

	constructor() {
		makeAutoObservable(this, {isMuted: false}, {autoBind: true});
		initializeStore(this, () => this.initPersistence());
	}

	private async initPersistence(): Promise<void> {
		await makePersistent(this, 'SoundboardListenerPrefs', ['localMutes']);
	}

	isMuted(userId: string): boolean {
		return this.localMutes[userId] ?? false;
	}

	setMuted(userId: string, muted: boolean): void {
		const next = {...this.localMutes};
		if (muted) {
			next[userId] = true;
		} else {
			delete next[userId];
		}
		this.localMutes = next;
		logger.debug(`Set soundboard mute for ${userId}: ${muted}`);
	}
}

export default new SoundboardListenerPrefs();
