// SPDX-License-Identifier: AGPL-3.0-or-later

import {makeAutoObservable} from 'mobx';

export type SoundboardPopoutAnchorKind = 'call' | 'sidebar';

// The soundboard keybind toggles the popout next to the call view's control bar when it is on screen,
// and falls back to the voice connection panel in the sidebar otherwise.
class SoundboardPopoutAnchors {
	callAnchorCount = 0;

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
	}

	register(kind: SoundboardPopoutAnchorKind): () => void {
		if (kind === 'sidebar') return () => {};
		this.callAnchorCount += 1;
		return () => this.unregisterCallAnchor();
	}

	private unregisterCallAnchor(): void {
		this.callAnchorCount = Math.max(0, this.callAnchorCount - 1);
	}

	ownsToggle(kind: SoundboardPopoutAnchorKind): boolean {
		return kind === 'call' || this.callAnchorCount === 0;
	}
}

export default new SoundboardPopoutAnchors();
