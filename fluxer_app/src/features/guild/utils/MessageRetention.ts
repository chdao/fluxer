// SPDX-License-Identifier: AGPL-3.0-or-later

import RuntimeConfig from '@app/features/app/state/RuntimeConfig';
import type {ComboboxOption} from '@app/features/ui/components/form/FormCombobox';
import {
	MESSAGE_RETENTION_CHANNEL_OFF,
	MESSAGE_RETENTION_DURATIONS_SECONDS,
} from '@fluxer/constants/src/MessageRetentionConstants';
import type {I18n, MessageDescriptor} from '@lingui/core';
import {msg} from '@lingui/core/macro';

/**
 * Message retention (charles/fluxer-native#1589): the dropdown values of the community and channel settings. The
 * combobox holds strings; `message_retention_seconds` is `null` (off on a community, "use the community's" on a
 * channel), `0` (off in a channel) or one of the allowed durations.
 */
export type MessageRetentionChoice = 'inherit' | 'off' | `${number}`;

const OFF_DESCRIPTOR = msg({
	message: 'Off',
	comment: 'Message retention dropdown in community and channel settings: messages are never deleted automatically.',
});
const USE_COMMUNITY_DESCRIPTOR = msg({
	message: 'Use community setting',
	comment:
		'Message retention dropdown in channel settings: the channel follows the community-wide message retention setting.',
});
const USE_COMMUNITY_WITH_VALUE_DESCRIPTOR = msg({
	message: 'Use community setting ({value})',
	comment:
		'Message retention dropdown in channel settings, showing the community-wide value in parentheses, e.g. "Use community setting (1 week)".',
});

const DURATION_DESCRIPTORS: Readonly<Record<number, MessageDescriptor>> = {
	86400: msg({message: '1 day', comment: 'Message retention dropdown: delete messages older than one day.'}),
	604800: msg({message: '1 week', comment: 'Message retention dropdown: delete messages older than one week.'}),
	2592000: msg({message: '1 month', comment: 'Message retention dropdown: delete messages older than 30 days.'}),
	7776000: msg({message: '3 months', comment: 'Message retention dropdown: delete messages older than 90 days.'}),
	15552000: msg({message: '6 months', comment: 'Message retention dropdown: delete messages older than 180 days.'}),
	31536000: msg({message: '1 year', comment: 'Message retention dropdown: delete messages older than 365 days.'}),
};

/** Whether this instance supports message retention (discovery `features.message_retention`). */
export function isMessageRetentionAvailable(): boolean {
	return RuntimeConfig.getSnapshotOrNull()?.features.message_retention === true;
}

export function retentionDurationLabel(i18n: I18n, seconds: number | null): string {
	const descriptor = seconds != null ? DURATION_DESCRIPTORS[seconds] : undefined;
	return descriptor ? i18n._(descriptor) : i18n._(OFF_DESCRIPTOR);
}

function durationOptions(i18n: I18n): Array<ComboboxOption<MessageRetentionChoice>> {
	return MESSAGE_RETENTION_DURATIONS_SECONDS.map((seconds) => ({
		value: `${seconds}` as MessageRetentionChoice,
		label: retentionDurationLabel(i18n, seconds),
	}));
}

/** Off and the six durations, for a community. */
export function guildRetentionOptions(i18n: I18n): ReadonlyArray<ComboboxOption<MessageRetentionChoice>> {
	return [{value: 'off', label: i18n._(OFF_DESCRIPTOR)}, ...durationOptions(i18n)];
}

/** "Use community setting", off and the six durations, for a channel. */
export function channelRetentionOptions(
	i18n: I18n,
	guildSeconds: number | null,
): ReadonlyArray<ComboboxOption<MessageRetentionChoice>> {
	return [
		{
			value: 'inherit',
			label:
				guildSeconds != null
					? i18n._(USE_COMMUNITY_WITH_VALUE_DESCRIPTOR, {value: retentionDurationLabel(i18n, guildSeconds)})
					: i18n._(USE_COMMUNITY_DESCRIPTOR),
		},
		{value: 'off', label: i18n._(OFF_DESCRIPTOR)},
		...durationOptions(i18n),
	];
}

export function guildChoiceOf(seconds: number | null): MessageRetentionChoice {
	return seconds != null && seconds > 0 ? (`${seconds}` as MessageRetentionChoice) : 'off';
}

export function guildSecondsOf(choice: MessageRetentionChoice): number | null {
	return choice === 'off' || choice === 'inherit' ? null : Number(choice);
}

export function channelChoiceOf(seconds: number | null): MessageRetentionChoice {
	if (seconds == null) return 'inherit';
	if (seconds === MESSAGE_RETENTION_CHANNEL_OFF) return 'off';
	return `${seconds}` as MessageRetentionChoice;
}

export function channelSecondsOf(choice: MessageRetentionChoice): number | null {
	if (choice === 'inherit') return null;
	if (choice === 'off') return MESSAGE_RETENTION_CHANNEL_OFF;
	return Number(choice);
}
