// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsSection} from '@app/features/guild/components/modals/guild_tabs/guild_overview_tab/components/GuildOverviewTabSettingsSection';
import type {FormInputs} from '@app/features/guild/utils/guild_tabs/GuildOverviewTabUtils';
import {
	guildChoiceOf,
	guildRetentionOptions,
	guildSecondsOf,
	type MessageRetentionChoice,
} from '@app/features/guild/utils/MessageRetention';
import {CompactComboboxRow} from '@app/features/user/components/modals/tabs/components/CompactComboboxRow';
import {msg} from '@lingui/core/macro';
import {Trans, useLingui} from '@lingui/react/macro';
import type React from 'react';
import type {UseFormReturn} from 'react-hook-form';
import {Controller} from 'react-hook-form';

const DELETE_MESSAGES_OLDER_THAN_DESCRIPTOR = msg({
	message: 'Delete messages older than',
	comment: 'Label of the message retention dropdown in community settings. Keep it concise.',
});

/** Community settings → Overview: the community-wide message retention (charles/fluxer-native#1589). */
export const MessageRetentionSection: React.FC<{
	form: UseFormReturn<FormInputs>;
	canManageGuild: boolean;
}> = ({form, canManageGuild}) => {
	const {i18n} = useLingui();
	return (
		<SettingsSection
			title={<Trans>Message retention</Trans>}
			description={
				<Trans>
					Messages older than this are deleted automatically in every channel that does not set its own value, a few
					minutes after they reach that age. Pinned messages are kept. Threads and forum posts follow their channel.
				</Trans>
			}
			data-flx="guild.guild-tabs.guild-overview-tab.message-retention-section.settings-section"
		>
			<Controller
				name="message_retention_seconds"
				control={form.control}
				render={({field}) => (
					<CompactComboboxRow<MessageRetentionChoice>
						label={i18n._(DELETE_MESSAGES_OLDER_THAN_DESCRIPTOR)}
						value={guildChoiceOf(field.value)}
						onChange={(choice) => field.onChange(guildSecondsOf(choice))}
						disabled={!canManageGuild}
						options={guildRetentionOptions(i18n)}
						isSearchable={false}
						controlWidth="medium"
						dataFlx="guild.guild-tabs.guild-overview-tab.message-retention-section.options.change"
						data-flx="guild.guild-tabs.guild-overview-tab.message-retention-section.compact-combobox-row.change"
					/>
				)}
				data-flx="guild.guild-tabs.guild-overview-tab.message-retention-section.controller"
			/>
		</SettingsSection>
	);
};
