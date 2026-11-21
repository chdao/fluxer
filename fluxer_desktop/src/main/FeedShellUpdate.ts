// SPDX-License-Identifier: AGPL-3.0-or-later

// Shell self updates for builds that bundle their renderer and carry a
// self-hosted update feed (FLUXER_UPDATE_BASE_URL, see SELF_HOSTING.md).
//
// Upstream drives shell updates from the module bootstrap (Bootstrap.ts), which
// a bundled-renderer build never runs. This arms the same update gate, poll and
// installers (DesktopUpdateGate, DesktopUpdatePoll, ShellSelfUpdate) without the
// module system:
//   - the poll checks the feed at startup and every ~90 s;
//   - a newer shell is downloaded and staged in the background right away
//     (upstream's stageShellUpdate);
//   - once staged, the renderer's update button / tray entry / Help menu prompt
//     (DesktopUpdateState.available) applies it and restarts;
//   - left alone, the download is installed when the app next quits (AppImage:
//     swapped in place on quit) or starts (Velopack applies a downloaded update
//     on startup).

import {createChildLogger} from '@electron/common/Logger';
import {resolveModulePollPlan} from '@electron/common/ModulePollPlan';
import {
	armDesktopUpdate,
	checkDesktopUpdateNow,
	type DesktopUpdateCheck,
	publishDesktopUpdateCheck,
} from '@electron/main/DesktopUpdateGate';
import {armDesktopUpdatePoll} from '@electron/main/DesktopUpdatePoll';
import {SELF_HOSTED_UPDATE_FEED_URL} from '@electron/main/ShellDownloadFormats';
import {resolveShellUpdatePlan, ShellUpdateCapability} from '@electron/main/ShellUpdateCapability';
import {app} from 'electron';

const logger = createChildLogger('FeedShellUpdate');

const FEED_CHECK_TIMEOUT_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what} timed out after ${timeoutMs} ms`)), timeoutMs);
		timer.unref();
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

let armed = false;

export async function armFeedShellUpdate(): Promise<void> {
	if (armed || SELF_HOSTED_UPDATE_FEED_URL == null || process.env.FLUXER_MODULES === '1') {
		return;
	}
	const plan = resolveShellUpdatePlan();
	if (plan.capability !== ShellUpdateCapability.SELF_UPDATE || plan.updater === 'electron') {
		logger.info('This install cannot update itself, the update menu offers a manual download instead', {
			capability: plan.capability,
		});
		return;
	}
	armed = true;
	const {applyDownloadedAppImageUpdateOnQuit, applyStagedShellUpdate, probeShellFeed, stageShellUpdate} = await import(
		'@electron/main/ShellSelfUpdate'
	);

	if (plan.updater === 'appimage') {
		const {sweepAbandonedAppImageUpdates} = await import('@electron/main/AppImageUpdate');
		try {
			const reclaimed = sweepAbandonedAppImageUpdates(plan.target);
			if (reclaimed.length > 0) {
				logger.info('Reclaimed abandoned AppImage staging directories', {count: reclaimed.length});
			}
		} catch (error) {
			logger.warn('Failed to reclaim abandoned AppImage staging directories', error);
		}
		// Velopack applies a staged update on quit by itself (ShellSelfUpdate arms
		// that when it stages); the AppImage swap is the fork's addition.
		app.on('will-quit', () => {
			try {
				const version = applyDownloadedAppImageUpdateOnQuit(plan.target);
				if (version != null) {
					logger.info('Installed the downloaded AppImage update on quit, the next launch runs it', {version});
				}
			} catch (error) {
				logger.error('Failed to install the downloaded AppImage update on quit', error);
			}
		});
	}

	const notReady: DesktopUpdateCheck = {shellReady: false, modulesReady: false};
	armDesktopUpdate({
		// Same model as upstream's DesktopUpdateRun: a check stages (downloads) the
		// update in the background, and the update button only applies it.
		check: async (): Promise<DesktopUpdateCheck> => {
			const probe = await withTimeout(probeShellFeed(plan), FEED_CHECK_TIMEOUT_MS, 'The update feed check');
			if (!probe.newer) {
				return notReady;
			}
			const staged = await stageShellUpdate(plan);
			if (staged.status === 'staged') {
				logger.info('Staged the shell update from the update feed', {latestVersion: probe.latestVersion});
				return {shellReady: true, modulesReady: false};
			}
			return notReady;
		},
		start: async (): Promise<void> => {
			logger.info('Installing the staged shell update from the update feed', {updater: plan.updater});
			const failure = applyStagedShellUpdate();
			if (failure == null) {
				logger.info('Restarting into the updated shell');
				return;
			}
			publishDesktopUpdateCheck(notReady);
			if (failure.reason === 'no-update') {
				return;
			}
			const {reportDesktopUpdateFailure} = await import('@electron/main/DesktopUpdatePrompt');
			void reportDesktopUpdateFailure(failure);
		},
	});

	logger.info('Checking the self-hosted update feed', {feed: SELF_HOSTED_UPDATE_FEED_URL, updater: plan.updater});
	armDesktopUpdatePoll({
		plan: resolveModulePollPlan(null),
		check: () => checkDesktopUpdateNow(),
		logger,
	});
}
