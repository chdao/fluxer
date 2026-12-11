// SPDX-License-Identifier: AGPL-3.0-or-later

import {showGenericErrorModal} from '@app/features/app/components/alerts/GenericErrorModalCommands';
import {ConfirmModal} from '@app/features/app/components/dialogs/ConfirmModal';
import {retentionDurationLabel} from '@app/features/guild/utils/MessageRetention';
import {failureMessage} from '@app/features/platform/utils/ResponseInspection';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import type {I18n} from '@lingui/core';
import {msg} from '@lingui/core/macro';

const TITLE_DESCRIPTOR = msg({
	message: 'Delete old messages?',
	comment:
		'Title of the confirmation shown when message retention is turned on or shortened in community or channel settings.',
});
const DESCRIPTION_DESCRIPTOR = msg({
	message:
		'Messages older than {duration} will start being deleted within a few minutes. This cannot be undone. Pinned messages are kept.',
	comment:
		'Body of the message retention confirmation. {duration} is a retention length such as "1 week" or "3 months".',
});
const CONFIRM_DESCRIPTOR = msg({
	message: 'Delete old messages',
	comment: 'Confirm button of the message retention confirmation.',
});
const SAVE_FAILED_DESCRIPTOR = msg({
	message: "Couldn't save message retention",
	comment: 'Title of the error dialog when saving the message retention setting failed after confirming.',
});
const TRY_AGAIN_DESCRIPTOR = msg({
	message: 'Try again in a moment.',
	comment: 'Fallback body of the error dialog when saving the message retention setting failed.',
});

/**
 * Whether a change deletes more than before and so asks for confirmation: retention turned on, or shortened. Both
 * values are effective ones in seconds, null meaning off.
 */
export function retentionTightens(before: number | null, after: number | null): boolean {
	return after !== null && (before === null || after < before);
}

/** Asks before turning retention on or shortening it; saves only on confirm (charles/fluxer-native#1589). */
export function confirmMessageRetention(i18n: I18n, seconds: number, save: () => Promise<void>): void {
	ModalCommands.push(
		modal(() => (
			<ConfirmModal
				title={i18n._(TITLE_DESCRIPTOR)}
				description={i18n._(DESCRIPTION_DESCRIPTOR, {duration: retentionDurationLabel(i18n, seconds)})}
				primaryText={i18n._(CONFIRM_DESCRIPTOR)}
				primaryVariant="danger"
				onPrimary={async () => {
					try {
						await save();
					} catch (error) {
						showGenericErrorModal({
							title: i18n._(SAVE_FAILED_DESCRIPTOR),
							message: failureMessage(error) ?? i18n._(TRY_AGAIN_DESCRIPTOR),
							dataFlx: 'guild.message-retention-confirm.generic-error-modal',
						});
					}
				}}
				data-flx="guild.message-retention-confirm.confirm-modal"
			/>
		)),
	);
}
