// SPDX-License-Identifier: AGPL-3.0-or-later

import type {FormInputs} from '@app/features/channel/components/modals/channel_tabs/channel_overview_tab/shared';
import {
	channelChoiceOf,
	channelRetentionOptions,
	channelSecondsOf,
	type MessageRetentionChoice,
} from '@app/features/guild/utils/MessageRetention';
import {CompactComboboxRow} from '@app/features/user/components/modals/tabs/components/CompactComboboxRow';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import type React from 'react';
import {Controller, type UseFormReturn} from 'react-hook-form';

const MESSAGE_RETENTION_DESCRIPTOR = msg({
	message: 'Delete messages older than',
	comment: 'Label of the message retention dropdown in channel settings. Keep it concise.',
});
const MESSAGE_RETENTION_DESCRIPTION_DESCRIPTOR = msg({
	message:
		'Messages in this channel and its threads are deleted automatically once they are older than this. Pinned messages are kept.',
	comment: 'Description under the message retention dropdown in channel settings.',
});

/** Channel settings → Overview: this channel's message retention (charles/fluxer-native#1589). */
export const MessageRetentionControl: React.FC<{
	form: UseFormReturn<FormInputs>;
	guildRetentionSeconds: number | null;
}> = ({form, guildRetentionSeconds}) => {
	const {i18n} = useLingui();
	return (
		<Controller
			name="message_retention_seconds"
			control={form.control}
			render={({field}) => (
				<CompactComboboxRow<MessageRetentionChoice>
					label={i18n._(MESSAGE_RETENTION_DESCRIPTOR)}
					description={i18n._(MESSAGE_RETENTION_DESCRIPTION_DESCRIPTOR)}
					value={channelChoiceOf(field.value ?? null)}
					onChange={(choice) => field.onChange(channelSecondsOf(choice))}
					options={channelRetentionOptions(i18n, guildRetentionSeconds)}
					isSearchable={false}
					controlWidth="large"
					dataFlx="channel.channel-tabs.channel-overview-tab.message-retention-control.options.change"
					data-flx="channel.channel-tabs.channel-overview-tab.message-retention-control.compact-combobox-row.change"
				/>
			)}
			data-flx="channel.channel-tabs.channel-overview-tab.message-retention-control.controller"
		/>
	);
};
