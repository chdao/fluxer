// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsSection} from '@app/features/app/components/dialogs/shared/SettingsSection';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {Button} from '@app/features/ui/button/Button';
import * as TextCopyCommands from '@app/features/ui/commands/TextCopyCommands';
import {Input} from '@app/features/ui/components/form/FormInput';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import styles from '@app/features/user/components/modals/tabs/DesktopStatusApiSection.module.css';
import type {VoiceStatusApiSettings} from '@app/types/electron.d';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import type React from 'react';
import {useEffect, useId, useState} from 'react';

const logger = new Logger('DesktopStatusApiSection');

const COMPANION_APPS_DESCRIPTOR = msg({
	message: 'Companion apps',
	comment:
		'Desktop settings section title for letting other apps on the same computer (stream decks, overlays) read voice status.',
});
const STATUS_API_DESCRIPTION_DESCRIPTOR = msg({
	message:
		'Lets apps on this computer, such as stream deck plugins, see your voice status: who is in your channel and who is talking.',
	comment: 'Description of the desktop companion apps settings section.',
});
const ENABLE_LOCAL_STATUS_API_DESCRIPTOR = msg({
	message: 'Enable local status API',
	comment: 'Desktop setting toggle that turns on a local-only API other apps on this computer can connect to.',
});
const CONNECTION_URL_DESCRIPTOR = msg({
	message: 'Connection URL',
	comment: 'Label for the read-only field showing the local WebSocket address companion apps connect to.',
});
const ACCESS_TOKEN_DESCRIPTOR = msg({
	message: 'Access token',
	comment: 'Label for the secret token companion apps must provide to connect. Keep it concise.',
});
const COPY_DESCRIPTOR = msg({
	message: 'Copy',
	comment: 'Short label in the desktop settings tab. Keep it concise.',
});
const REGENERATE_DESCRIPTOR = msg({
	message: 'Regenerate',
	comment: 'Short label in the desktop settings tab. Keep it concise.',
});
const REGENERATE_HINT_DESCRIPTOR = msg({
	message: 'Regenerating the token disconnects apps that use the current one.',
	comment: 'Hint below the access token in desktop settings.',
});
const PORT_IN_USE_DESCRIPTOR = msg({
	message: "The status API can't start because another program is using port {port}.",
	comment: 'Warning in desktop settings. Preserve {port}; it is a network port number inserted by code.',
});

function buildConnectionUrl(port: number): string {
	return `ws://127.0.0.1:${port}/status`;
}

export const DesktopStatusApiSection: React.FC = () => {
	const {i18n} = useLingui();
	const urlInputId = useId();
	const tokenInputId = useId();
	const [settings, setSettings] = useState<VoiceStatusApiSettings | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		const electronApi = getElectronAPI();
		if (!electronApi?.getVoiceStatusApiSettings) return;
		let cancelled = false;
		void electronApi
			.getVoiceStatusApiSettings()
			.then((next) => {
				if (!cancelled) setSettings(next);
			})
			.catch((error) => logger.error('Failed to read status API settings', error));
		const unsubscribe = electronApi.onVoiceStatusApiSettingsChanged?.((next) => setSettings(next));
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, []);
	if (!settings) return null;
	const runUpdate = async (update: () => Promise<VoiceStatusApiSettings> | undefined) => {
		setBusy(true);
		try {
			const next = await update();
			if (next) setSettings(next);
		} catch (error) {
			logger.error('Failed to update status API settings', error);
		} finally {
			setBusy(false);
		}
	};
	const handleEnabledChange = (enabled: boolean) => {
		void runUpdate(() => getElectronAPI()?.setVoiceStatusApiEnabled?.(enabled));
	};
	const handleRegenerate = () => {
		void runUpdate(() => getElectronAPI()?.regenerateVoiceStatusApiToken?.());
	};
	const connectionUrl = buildConnectionUrl(settings.port);
	return (
		<SettingsSection
			id="companion-apps"
			title={i18n._(COMPANION_APPS_DESCRIPTOR)}
			description={i18n._(STATUS_API_DESCRIPTION_DESCRIPTOR)}
			data-flx="user.desktop-status-api-section.settings-section"
		>
			<Switch
				label={i18n._(ENABLE_LOCAL_STATUS_API_DESCRIPTOR)}
				value={settings.enabled}
				disabled={busy}
				onChange={handleEnabledChange}
				data-flx="user.desktop-status-api-section.switch.enabled"
			/>
			{settings.enabled && (
				<div className={styles.fieldStack} data-flx="user.desktop-status-api-section.field-stack">
					{!settings.available && (
						<p className={styles.warning} data-flx="user.desktop-status-api-section.port-in-use">
							{i18n._(PORT_IN_USE_DESCRIPTOR, {port: settings.port})}
						</p>
					)}
					<div className={styles.fieldRow} data-flx="user.desktop-status-api-section.url-row">
						<div className={styles.fieldInput} data-flx="user.desktop-status-api-section.field-input">
							<Input
								id={urlInputId}
								label={i18n._(CONNECTION_URL_DESCRIPTOR)}
								type="text"
								value={connectionUrl}
								readOnly
								data-flx="user.desktop-status-api-section.input.url"
							/>
						</div>
						<div className={styles.fieldActions} data-flx="user.desktop-status-api-section.field-actions">
							<Button
								variant="secondary"
								compact
								onClick={() => void TextCopyCommands.copy(i18n, connectionUrl)}
								data-flx="user.desktop-status-api-section.button.copy-url"
							>
								{i18n._(COPY_DESCRIPTOR)}
							</Button>
						</div>
					</div>
					<div className={styles.fieldRow} data-flx="user.desktop-status-api-section.token-row">
						<div className={styles.fieldInput} data-flx="user.desktop-status-api-section.field-input--2">
							<Input
								id={tokenInputId}
								label={i18n._(ACCESS_TOKEN_DESCRIPTOR)}
								type="password"
								autoComplete="off"
								value={settings.token ?? ''}
								readOnly
								data-flx="user.desktop-status-api-section.input.token"
							/>
						</div>
						<div className={styles.fieldActions} data-flx="user.desktop-status-api-section.field-actions--2">
							<Button
								variant="secondary"
								compact
								disabled={!settings.token}
								onClick={() => {
									if (settings.token) void TextCopyCommands.copy(i18n, settings.token);
								}}
								data-flx="user.desktop-status-api-section.button.copy-token"
							>
								{i18n._(COPY_DESCRIPTOR)}
							</Button>
							<Button
								variant="danger"
								compact
								submitting={busy}
								onClick={handleRegenerate}
								data-flx="user.desktop-status-api-section.button.regenerate-token"
							>
								{i18n._(REGENERATE_DESCRIPTOR)}
							</Button>
						</div>
					</div>
					<p className={styles.hint} data-flx="user.desktop-status-api-section.regenerate-hint">
						{i18n._(REGENERATE_HINT_DESCRIPTOR)}
					</p>
				</div>
			)}
		</SettingsSection>
	);
};
