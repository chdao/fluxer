// SPDX-License-Identifier: AGPL-3.0-or-later

import {makePersistent} from '@app/features/platform/utils/MobXPersistence';
import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import {DEFAULT_NATURAL_TTS_VOICE_ID, findNaturalTtsVoice} from '@fluxer/desktop_ipc/src/NaturalTtsContract';
import {makeAutoObservable} from 'mobx';

// Kept on this device rather than synced: the voice model is downloaded per device.
class NaturalTtsPrefs {
	enabled = true;
	voiceId = DEFAULT_NATURAL_TTS_VOICE_ID;

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
		initializeStore(this, () => this.initPersistence());
	}

	private async initPersistence(): Promise<void> {
		await makePersistent(this, 'NaturalTtsPrefs', ['enabled', 'voiceId']);
	}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
	}

	setVoiceId(voiceId: string): void {
		if (findNaturalTtsVoice(voiceId)) this.voiceId = voiceId;
	}
}

export default new NaturalTtsPrefs();
