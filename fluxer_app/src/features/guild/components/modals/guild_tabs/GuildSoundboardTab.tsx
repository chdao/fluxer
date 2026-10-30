// SPDX-License-Identifier: AGPL-3.0-or-later

import {GenericErrorModal} from '@app/features/app/components/alerts/GenericErrorModal';
import {showGenericErrorModal} from '@app/features/app/components/alerts/GenericErrorModalCommands';
import {ConfirmModal} from '@app/features/app/components/dialogs/ConfirmModal';
import {StatusSlate} from '@app/features/app/components/dialogs/shared/StatusSlate';
import {GuildSoundboardSoundModal} from '@app/features/expressions/components/modals/GuildSoundboardSoundModal';
import styles from '@app/features/guild/components/modals/guild_tabs/GuildSoundboardTab.module.css';
import {UploadDropZone} from '@app/features/guild/components/UploadDropZone';
import {UploadSlotInfo} from '@app/features/guild/components/UploadSlotInfo';
import Guilds from '@app/features/guild/state/Guilds';
import {
	TRY_AGAIN_DESCRIPTOR,
	TRY_AGAIN_IN_A_MOMENT_DESCRIPTOR,
} from '@app/features/i18n/utils/CommonMessageDescriptors';
import {getCachedNumberFormat} from '@app/features/i18n/utils/IntlCache';
import {openFilePicker} from '@app/features/messaging/utils/FilePickerUtils';
import {formatFileSize} from '@app/features/messaging/utils/FileUtils';
import {
	isValidEntranceSoundFile as isValidSoundFile,
	ENTRANCE_SOUND_FILE_PICKER_ACCEPT as SOUND_FILE_PICKER_ACCEPT,
} from '@app/features/notification/utils/EntranceSoundClientValidators';
import Permission from '@app/features/permissions/state/Permission';
import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import {Input} from '@app/features/ui/components/form/FormInput';
import {Spinner} from '@app/features/ui/components/Spinner';
import FocusRing from '@app/features/ui/focus_ring/FocusRing';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import {formatRoundedPercentage} from '@app/features/ui/utils/PercentageFormatting';
import Users from '@app/features/user/state/Users';
import * as NicknameUtils from '@app/features/user/utils/NicknameUtils';
import {INVALID_AUDIO_FILE_DESCRIPTOR} from '@app/features/user/utils/UserMessageDescriptors';
import * as SoundboardCommands from '@app/features/voice/commands/SoundboardCommands';
import {openEntranceSoundTrimmerModal} from '@app/features/voice/components/EntranceSoundTrimmerModal';
import {SoundboardEmoji} from '@app/features/voice/components/soundboard/SoundboardEmoji';
import GuildSoundboard from '@app/features/voice/state/GuildSoundboard';
import type {SoundboardSound} from '@app/features/voice/utils/SoundboardSounds';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {
	MAX_GUILD_SOUNDBOARD_SOUNDS,
	SOUNDBOARD_SOUND_MAX_BYTES,
	SOUNDBOARD_SOUND_MAX_DURATION_MS,
} from '@fluxer/constants/src/SoundboardConstants';
import type {I18n} from '@lingui/core';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {
	MagnifyingGlassIcon,
	MusicNotesIcon,
	PencilSimpleIcon,
	PlayIcon,
	TrashIcon,
	WarningCircleIcon,
} from '@phosphor-icons/react';
import {matchSorter} from 'match-sorter';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useMemo, useState} from 'react';

// Larger sources are fine because the trimmer re-encodes only the selected clip, which is then held to the upload cap.
const SOUND_SOURCE_FILE_MAX_BYTES = 50 * 1024 * 1024;

const SEARCH_SOUNDS_DESCRIPTOR = msg({
	message: 'Search sounds',
	comment: 'Placeholder and accessible label of the search box in the community soundboard settings.',
});
const SOUND_SLOTS_DESCRIPTOR = msg({
	message: 'Sound slots',
	comment: 'Heading of the slot counter in the community soundboard settings, shown as "n / limit".',
});
const UPLOAD_SOUND_DESCRIPTOR = msg({
	message: 'Upload sound',
	comment: 'Button in the community soundboard settings that picks an audio file to add as a sound.',
});
const SOUND_UPLOAD_REQUIREMENTS_DESCRIPTOR = msg({
	message:
		'Sounds can be up to {maxSeconds} seconds long and must be {maxSize} or smaller. MP3, OGG, M4A, and WAV files work. You can trim longer files before uploading.',
	comment:
		'Description in the community soundboard upload section. {maxSeconds} is the maximum length in seconds, {maxSize} the formatted size limit.',
});
const DROP_SOUND_DESCRIPTOR = msg({
	message: 'Drag and drop an audio file here (one at a time)',
	comment: 'Hint in the drop zone of the community soundboard settings.',
});
const TRIM_SOUND_DESCRIPTOR = msg({
	message: 'Trim sound',
	comment: 'Title of the modal that crops an audio file down to the soundboard length cap.',
});
const NO_SOUND_SLOTS_DESCRIPTOR = msg({
	message: 'No sound slots available',
	comment: 'Title of the error modal when the community has reached its soundboard sound limit.',
});
const NO_SOUND_SLOTS_BODY_DESCRIPTOR = msg({
	message: "You've reached the maximum number of sounds. Delete some existing sounds to make room.",
	comment:
		'Body of the error modal when the community has reached its soundboard sound limit. Do not suggest that communities can be upgraded.',
});
const SOUND_FILE_TOO_LARGE_DESCRIPTOR = msg({
	message: 'Audio files must be {limit} or smaller.',
	comment: 'Error modal body when the picked soundboard source file is too large to process.',
});
const UNSUPPORTED_AUDIO_DESCRIPTOR = msg({
	message: 'Unsupported audio file.',
	comment: 'Error modal body when the picked soundboard file has an unsupported audio format.',
});
const NO_SOUNDS_DESCRIPTOR = msg({
	message: 'No sounds yet',
	comment: 'Empty-state title in the community soundboard settings.',
});
const NO_SOUNDS_BODY_DESCRIPTOR = msg({
	message: 'Upload short clips that members can play for everyone in voice channels.',
	comment: 'Empty-state description in the community soundboard settings.',
});
const NO_SOUNDS_FOUND_DESCRIPTOR = msg({
	message: 'No sounds found',
	comment: 'Empty-state title in the community soundboard settings when the search matches nothing.',
});
const NO_SOUNDS_FOUND_BODY_DESCRIPTOR = msg({
	message: 'No sounds found matching your search.',
	comment: 'Empty-state description in the community soundboard settings when the search matches nothing.',
});
const FAILED_TO_LOAD_SOUNDS_DESCRIPTOR = msg({
	message: 'Failed to load sounds',
	comment: 'Error title in the community soundboard settings.',
});
const FAILED_TO_LOAD_SOUNDS_BODY_DESCRIPTOR = msg({
	message: 'There was an error loading the sounds. Try again.',
	comment: 'Error description in the community soundboard settings.',
});
const PREVIEW_SOUND_DESCRIPTOR = msg({
	message: 'Preview {name}',
	comment:
		'Accessible label of the button that plays a soundboard sound only for the current user. {name} is the sound name.',
});
const EDIT_SOUND_DESCRIPTOR = msg({
	message: 'Edit {name}',
	comment: 'Accessible label of the button that edits a soundboard sound. {name} is the sound name.',
});
const DELETE_SOUND_DESCRIPTOR = msg({
	message: 'Delete {name}',
	comment: 'Accessible label of the button that deletes a soundboard sound. {name} is the sound name.',
});
const DELETE_SOUND_TITLE_DESCRIPTOR = msg({
	message: 'Delete sound',
	comment: 'Title of the confirmation modal before deleting a soundboard sound.',
});
const DELETE_SOUND_BODY_DESCRIPTOR = msg({
	message: 'Delete {name}? Members will no longer be able to play it.',
	comment: 'Body of the confirmation modal before deleting a soundboard sound. {name} is the sound name.',
});
const DELETE_DESCRIPTOR = msg({
	message: 'Delete',
	comment: 'Primary button of the confirmation modal that deletes a soundboard sound.',
});
const COULD_NOT_DELETE_SOUND_DESCRIPTOR = msg({
	message: "Couldn't delete this sound",
	comment: 'Title of the error modal shown when deleting a soundboard sound fails.',
});
const SOUND_DETAILS_DESCRIPTOR = msg({
	message: '{duration} · {volume} volume',
	comment:
		'Secondary line under a soundboard sound name in community settings. {duration} is the formatted length (e.g. 1.5 s), {volume} the formatted volume percentage.',
});
const UPLOADED_BY_DESCRIPTOR = msg({
	message: 'Uploaded by {name}',
	comment: 'Secondary line under a soundboard sound in community settings naming who uploaded it.',
});

function deriveSoundName(file: File): string {
	const name = SoundboardCommands.deriveSoundboardSoundName(file.name);
	return name.length >= 2 ? name : '';
}

function formatSoundDuration(i18n: I18n, durationMs: number): string {
	return getCachedNumberFormat(i18n.locale, {
		style: 'unit',
		unit: 'second',
		unitDisplay: 'narrow',
		maximumFractionDigits: 1,
	}).format(Math.max(0, durationMs) / 1000);
}

interface SoundRowProps {
	guildId: string;
	sound: SoundboardSound;
	canModify: boolean;
}

const SoundRow = observer(function SoundRow({guildId, sound, canModify}: SoundRowProps) {
	const {i18n} = useLingui();
	const uploader = sound.userId ? Users.getUser(sound.userId) : null;
	const handleEdit = () => {
		ModalCommands.push(
			modal(() => (
				<GuildSoundboardSoundModal
					mode="edit"
					guildId={guildId}
					sound={sound}
					data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.guild-soundboard-sound-modal"
				/>
			)),
		);
	};
	const handleDelete = () => {
		ModalCommands.push(
			modal(() => (
				<ConfirmModal
					title={i18n._(DELETE_SOUND_TITLE_DESCRIPTOR)}
					description={i18n._(DELETE_SOUND_BODY_DESCRIPTOR, {name: sound.name})}
					primaryText={i18n._(DELETE_DESCRIPTOR)}
					primaryVariant="danger"
					onPrimary={async () => {
						try {
							await SoundboardCommands.remove(guildId, sound.soundId);
						} catch {
							showGenericErrorModal({
								title: i18n._(COULD_NOT_DELETE_SOUND_DESCRIPTOR),
								message: i18n._(TRY_AGAIN_IN_A_MOMENT_DESCRIPTOR),
								dataFlx: 'guild.guild-tabs.guild-soundboard-tab.sound-row.delete-error-modal',
							});
						}
					}}
					data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.delete-confirm-modal"
				/>
			)),
		);
	};
	return (
		<li className={styles.row} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.row">
			<span className={styles.rowEmoji} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.row-emoji">
				<SoundboardEmoji
					emojiId={sound.emojiId}
					emojiName={sound.emojiName}
					size={24}
					data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.soundboard-emoji"
				/>
			</span>
			<div className={styles.rowText} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.row-text">
				<span className={styles.rowName} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.row-name">
					{sound.name}
				</span>
				<span className={styles.rowMeta} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.row-meta">
					{i18n._(SOUND_DETAILS_DESCRIPTOR, {
						duration: formatSoundDuration(i18n, sound.durationMs),
						volume: formatRoundedPercentage(i18n.locale, sound.volume * 100),
					})}
					{uploader && (
						<>
							{' · '}
							{i18n._(UPLOADED_BY_DESCRIPTOR, {name: NicknameUtils.getNickname(uploader, guildId)})}
						</>
					)}
				</span>
			</div>
			<div className={styles.rowActions} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.row-actions">
				<Tooltip
					text={i18n._(PREVIEW_SOUND_DESCRIPTOR, {name: sound.name})}
					data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.preview-tooltip"
				>
					<FocusRing offset={-2} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.preview-focus-ring">
						<button
							type="button"
							className={styles.iconButton}
							onClick={() => void SoundboardCommands.preview(sound)}
							aria-label={i18n._(PREVIEW_SOUND_DESCRIPTOR, {name: sound.name})}
							data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.icon-button.preview"
						>
							<PlayIcon
								size={remFromPx(16)}
								weight="fill"
								data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.play-icon"
							/>
						</button>
					</FocusRing>
				</Tooltip>
				{canModify && (
					<>
						<Tooltip
							text={i18n._(EDIT_SOUND_DESCRIPTOR, {name: sound.name})}
							data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.edit-tooltip"
						>
							<FocusRing offset={-2} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.edit-focus-ring">
								<button
									type="button"
									className={styles.iconButton}
									onClick={handleEdit}
									aria-label={i18n._(EDIT_SOUND_DESCRIPTOR, {name: sound.name})}
									data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.icon-button.edit"
								>
									<PencilSimpleIcon
										size={remFromPx(16)}
										weight="bold"
										data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.pencil-simple-icon"
									/>
								</button>
							</FocusRing>
						</Tooltip>
						<Tooltip
							text={i18n._(DELETE_SOUND_DESCRIPTOR, {name: sound.name})}
							data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.delete-tooltip"
						>
							<FocusRing offset={-2} data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.delete-focus-ring">
								<button
									type="button"
									className={styles.iconButtonDanger}
									onClick={handleDelete}
									aria-label={i18n._(DELETE_SOUND_DESCRIPTOR, {name: sound.name})}
									data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.icon-button.delete"
								>
									<TrashIcon
										size={remFromPx(16)}
										weight="bold"
										data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row.trash-icon"
									/>
								</button>
							</FocusRing>
						</Tooltip>
					</>
				)}
			</div>
		</li>
	);
});

const GuildSoundboardTab: React.FC<{guildId: string}> = observer(function GuildSoundboardTab({guildId}) {
	const {i18n} = useLingui();
	const [searchQuery, setSearchQuery] = useState('');
	const guild = Guilds.getGuild(guildId);
	const canCreateExpressions = Permission.can(Permissions.CREATE_EXPRESSIONS, {guildId});
	const canManageExpressions = Permission.can(Permissions.MANAGE_EXPRESSIONS, {guildId});
	const currentUserId = Users.currentUserId;
	const loadStatus = GuildSoundboard.getGuildLoadStatus(guildId);
	const sounds = GuildSoundboard.getGuildSounds(guildId);
	const maxSounds = guild?.maxSoundboardSounds ?? MAX_GUILD_SOUNDBOARD_SOUNDS;

	useEffect(() => {
		void GuildSoundboard.loadGuild(guildId, true);
	}, [guildId]);

	const filteredSounds = useMemo(() => {
		if (!searchQuery) return sounds;
		return matchSorter([...sounds], searchQuery, {keys: [(sound) => sound.name]});
	}, [sounds, searchQuery]);

	const canModifySound = useCallback(
		(sound: SoundboardSound): boolean => {
			if (canManageExpressions) return true;
			return canCreateExpressions && sound.userId != null && sound.userId === currentUserId;
		},
		[canManageExpressions, canCreateExpressions, currentUserId],
	);

	const slotsFull = sounds.length >= maxSounds;
	const showNoSoundSlotsModal = useCallback(() => {
		ModalCommands.push(
			modal(() => (
				<GenericErrorModal
					title={i18n._(NO_SOUND_SLOTS_DESCRIPTOR)}
					message={i18n._(NO_SOUND_SLOTS_BODY_DESCRIPTOR)}
					data-flx="guild.guild-tabs.guild-soundboard-tab.no-sound-slots-modal"
				/>
			)),
		);
	}, [i18n]);

	const startUpload = useCallback(
		(file: File) => {
			if (slotsFull) {
				showNoSoundSlotsModal();
				return;
			}
			const validation = isValidSoundFile(file, SOUND_SOURCE_FILE_MAX_BYTES);
			if (!validation.valid) {
				showGenericErrorModal({
					title: i18n._(INVALID_AUDIO_FILE_DESCRIPTOR),
					message:
						validation.reason === 'too_large'
							? i18n._(SOUND_FILE_TOO_LARGE_DESCRIPTOR, {
									limit: formatFileSize(i18n.locale, SOUND_SOURCE_FILE_MAX_BYTES),
								})
							: i18n._(UNSUPPORTED_AUDIO_DESCRIPTOR),
					dataFlx: 'guild.guild-tabs.guild-soundboard-tab.invalid-audio-modal',
				});
				return;
			}
			const initialName = deriveSoundName(file);
			openEntranceSoundTrimmerModal({
				sourceFile: file,
				title: i18n._(TRIM_SOUND_DESCRIPTOR),
				maxDurationMs: SOUNDBOARD_SOUND_MAX_DURATION_MS,
				maxBytes: SOUNDBOARD_SOUND_MAX_BYTES,
				downmixToMono: false,
				onConfirm: (trimmed) => {
					ModalCommands.push(
						modal(() => (
							<GuildSoundboardSoundModal
								mode="create"
								guildId={guildId}
								audio={trimmed.blob}
								durationMs={trimmed.durationMs}
								initialName={initialName}
								data-flx="guild.guild-tabs.guild-soundboard-tab.guild-soundboard-sound-modal"
							/>
						)),
					);
				},
			});
		},
		[slotsFull, showNoSoundSlotsModal, guildId, i18n],
	);

	const handleUploadClick = useCallback(async () => {
		if (slotsFull) {
			showNoSoundSlotsModal();
			return;
		}
		const [file] = await openFilePicker({accept: SOUND_FILE_PICKER_ACCEPT});
		if (file) startUpload(file);
	}, [slotsFull, showNoSoundSlotsModal, startUpload]);

	const handleDrop = useCallback(
		(files: Array<File>) => {
			const file = files[0];
			if (file) startUpload(file);
		},
		[startUpload],
	);

	return (
		<div className={styles.container} data-flx="guild.guild-tabs.guild-soundboard-tab.container">
			<div className={styles.controls} data-flx="guild.guild-tabs.guild-soundboard-tab.controls">
				<Input
					type="text"
					placeholder={i18n._(SEARCH_SOUNDS_DESCRIPTOR)}
					aria-label={i18n._(SEARCH_SOUNDS_DESCRIPTOR)}
					value={searchQuery}
					onChange={(event) => setSearchQuery(event.target.value)}
					leftIcon={
						<MagnifyingGlassIcon
							size={remFromPx(16)}
							weight="bold"
							data-flx="guild.guild-tabs.guild-soundboard-tab.magnifying-glass-icon"
						/>
					}
					className={styles.searchInput}
					data-flx="guild.guild-tabs.guild-soundboard-tab.search-input.set-search-query.text"
				/>
			</div>
			{canCreateExpressions && (
				<>
					<UploadSlotInfo
						title={i18n._(SOUND_SLOTS_DESCRIPTOR)}
						currentCount={sounds.length}
						maxCount={maxSounds}
						uploadButtonText={i18n._(UPLOAD_SOUND_DESCRIPTOR)}
						onUploadClick={handleUploadClick}
						description={i18n._(SOUND_UPLOAD_REQUIREMENTS_DESCRIPTOR, {
							maxSeconds: SOUNDBOARD_SOUND_MAX_DURATION_MS / 1000,
							maxSize: formatFileSize(i18n.locale, SOUNDBOARD_SOUND_MAX_BYTES),
						})}
						data-flx="guild.guild-tabs.guild-soundboard-tab.upload-slot-info"
					/>
					<UploadDropZone
						onDrop={handleDrop}
						description={i18n._(DROP_SOUND_DESCRIPTOR)}
						acceptMultiple={false}
						data-flx="guild.guild-tabs.guild-soundboard-tab.upload-drop-zone"
					/>
				</>
			)}
			{loadStatus === 'pending' && sounds.length === 0 && (
				<div className={styles.spinnerContainer} data-flx="guild.guild-tabs.guild-soundboard-tab.spinner-container">
					<Spinner data-flx="guild.guild-tabs.guild-soundboard-tab.spinner" />
				</div>
			)}
			{loadStatus === 'error' && (
				<StatusSlate
					Icon={WarningCircleIcon}
					title={i18n._(FAILED_TO_LOAD_SOUNDS_DESCRIPTOR)}
					description={i18n._(FAILED_TO_LOAD_SOUNDS_BODY_DESCRIPTOR)}
					actions={[
						{
							text: i18n._(TRY_AGAIN_DESCRIPTOR),
							onClick: () => void GuildSoundboard.loadGuild(guildId, true),
							variant: 'primary',
						},
					]}
					fullHeight={true}
					data-flx="guild.guild-tabs.guild-soundboard-tab.status-slate.error"
				/>
			)}
			{loadStatus === 'loaded' && sounds.length === 0 && (
				<StatusSlate
					Icon={MusicNotesIcon}
					title={i18n._(NO_SOUNDS_DESCRIPTOR)}
					description={i18n._(NO_SOUNDS_BODY_DESCRIPTOR)}
					fullHeight={true}
					data-flx="guild.guild-tabs.guild-soundboard-tab.status-slate.empty"
				/>
			)}
			{searchQuery && sounds.length > 0 && filteredSounds.length === 0 && (
				<StatusSlate
					Icon={MagnifyingGlassIcon}
					title={i18n._(NO_SOUNDS_FOUND_DESCRIPTOR)}
					description={i18n._(NO_SOUNDS_FOUND_BODY_DESCRIPTOR)}
					fullHeight={true}
					data-flx="guild.guild-tabs.guild-soundboard-tab.status-slate.no-results"
				/>
			)}
			{filteredSounds.length > 0 && (
				<ul className={styles.list} data-flx="guild.guild-tabs.guild-soundboard-tab.list">
					{filteredSounds.map((sound) => (
						<SoundRow
							key={sound.soundId}
							guildId={guildId}
							sound={sound}
							canModify={canModifySound(sound)}
							data-flx="guild.guild-tabs.guild-soundboard-tab.sound-row"
						/>
					))}
				</ul>
			)}
		</div>
	);
});

export default GuildSoundboardTab;
