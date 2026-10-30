// SPDX-License-Identifier: AGPL-3.0-or-later

import {ResettableStates} from '@app/features/app/state/ResettableStates';
import {makeAutoObservable} from 'mobx';

const MIN_EFFECT_VISIBLE_MS = 1500;
const EFFECT_TAIL_MS = 400;

export interface SoundboardEffect {
	key: number;
	channelId: string;
	soundName: string | null;
	emojiId: string | null;
	emojiName: string | null;
}

class SoundboardEffects {
	activeByUserId: Map<string, SoundboardEffect> = new Map();
	private nextKey = 1;
	private timers: Map<string, ReturnType<typeof setTimeout>> = new Map();

	constructor() {
		makeAutoObservable<this, 'nextKey' | 'timers'>(this, {nextKey: false, timers: false}, {autoBind: true});
	}

	getActiveEffect(userId: string | null | undefined, channelId?: string | null): SoundboardEffect | null {
		if (!userId) return null;
		const effect = this.activeByUserId.get(userId) ?? null;
		if (effect && channelId != null && effect.channelId !== channelId) return null;
		return effect;
	}

	show(params: {
		userId: string;
		channelId: string;
		soundName: string | null;
		emojiId: string | null;
		emojiName: string | null;
		durationMs: number;
	}): void {
		const {userId, durationMs, ...effect} = params;
		this.activeByUserId.set(userId, {...effect, key: this.nextKey++});
		const existing = this.timers.get(userId);
		if (existing) clearTimeout(existing);
		const timer = setTimeout(
			() => this.clear(userId),
			Math.max(MIN_EFFECT_VISIBLE_MS, Math.max(0, durationMs) + EFFECT_TAIL_MS),
		);
		this.timers.set(userId, timer);
	}

	clear(userId: string): void {
		const timer = this.timers.get(userId);
		if (timer) clearTimeout(timer);
		this.timers.delete(userId);
		this.activeByUserId.delete(userId);
	}

	reset(): void {
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.activeByUserId.clear();
	}
}

const soundboardEffects = new SoundboardEffects();

ResettableStates.register(soundboardEffects, () => soundboardEffects.reset());

export default soundboardEffects;
