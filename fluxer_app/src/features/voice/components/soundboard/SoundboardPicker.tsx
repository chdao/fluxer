// SPDX-License-Identifier: AGPL-3.0-or-later

import {GuildSettingsModal} from '@app/features/guild/components/modals/GuildSettingsModal';
import {GuildIcon} from '@app/features/guild/components/popouts/GuildIcon';
import GuildList from '@app/features/guild/state/GuildList';
import Guilds from '@app/features/guild/state/Guilds';
import {
	ADD_TO_FAVORITES_DESCRIPTOR,
	FAVORITES_DESCRIPTOR,
	REMOVE_FROM_FAVORITES_DESCRIPTOR,
	TRY_AGAIN_DESCRIPTOR,
} from '@app/features/i18n/utils/CommonMessageDescriptors';
import Permission from '@app/features/permissions/state/Permission';
import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import menuItemStyles from '@app/features/ui/action_menu/items/MenuItems.module.css';
import {MenuGroup} from '@app/features/ui/action_menu/MenuGroup';
import {MenuItem} from '@app/features/ui/action_menu/MenuItem';
import * as ContextMenuCommands from '@app/features/ui/commands/ContextMenuCommands';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import * as ToastCommands from '@app/features/ui/commands/ToastCommands';
import {Input} from '@app/features/ui/components/form/FormInput';
import {Scroller} from '@app/features/ui/components/Scroller';
import {Spinner} from '@app/features/ui/components/Spinner';
import FocusRing from '@app/features/ui/focus_ring/FocusRing';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import * as SoundboardCommands from '@app/features/voice/commands/SoundboardCommands';
import {SoundboardEmoji} from '@app/features/voice/components/soundboard/SoundboardEmoji';
import styles from '@app/features/voice/components/soundboard/SoundboardPicker.module.css';
import {getEffectiveAudioState} from '@app/features/voice/engine/VoiceEffectiveAudioState';
import GuildSoundboard from '@app/features/voice/state/GuildSoundboard';
import SoundboardFavorites from '@app/features/voice/state/SoundboardFavorites';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import type {SoundboardSound} from '@app/features/voice/utils/SoundboardSounds';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import type {I18n, MessageDescriptor} from '@lingui/core';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {
	MagnifyingGlassIcon,
	PlayIcon,
	PlusIcon,
	SpeakerSlashIcon,
	StarIcon,
	WarningCircleIcon,
} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useMemo, useState} from 'react';

const SEARCH_SOUNDS_DESCRIPTOR = msg({
	message: 'Search sounds',
	comment: 'Placeholder and accessible label of the search box in the soundboard panel.',
});
const DEFAULT_SOUNDS_DESCRIPTOR = msg({
	message: 'Default sounds',
	comment: 'Section heading in the soundboard panel for the built-in sounds that ship with the app.',
});
const NO_SOUNDS_FOUND_DESCRIPTOR = msg({
	message: 'No sounds match your search.',
	comment: 'Empty-state text in the soundboard panel when the search query matches nothing.',
});
const NO_COMMUNITY_SOUNDS_DESCRIPTOR = msg({
	message: 'This community has no sounds yet.',
	comment: 'Empty-state text in the soundboard panel when the current community has not uploaded any sounds.',
});
const UPLOAD_SOUND_DESCRIPTOR = msg({
	message: 'Upload a sound',
	comment: 'Link in the empty soundboard section that opens the community soundboard settings.',
});
const COULD_NOT_LOAD_SOUNDS_DESCRIPTOR = msg({
	message: "Couldn't load sounds.",
	comment: 'Error text in a soundboard panel section when the community sounds failed to load.',
});
const PREVIEW_SOUND_DESCRIPTOR = msg({
	message: 'Preview {name}',
	comment:
		'Accessible label of the button that plays a soundboard sound only for the current user. {name} is the sound name.',
});
const PLAY_SOUND_DESCRIPTOR = msg({
	message: 'Play {name}',
	comment: 'Accessible label of a soundboard sound button that plays it for everyone in the voice channel.',
});
const SOUND_UNAVAILABLE_DESCRIPTOR = msg({
	message: 'This sound is unavailable.',
	comment: 'Tooltip on a soundboard sound that can no longer be played.',
});
const NO_SOUNDBOARD_PERMISSION_DESCRIPTOR = msg({
	message: "You don't have permission to use the soundboard in this channel.",
	comment: 'Notice in the soundboard panel when the user lacks the Use soundboard permission in the voice channel.',
});
const NO_SPEAK_PERMISSION_DESCRIPTOR = msg({
	message: "You can't play sounds because you don't have permission to speak in this channel.",
	comment: 'Notice in the soundboard panel when the user lacks the Speak permission in the voice channel.',
});
const MUTED_DESCRIPTOR = msg({
	message: 'Unmute to play sounds.',
	comment: 'Notice in the soundboard panel while the user is muted (by themselves or by a moderator).',
});
const DEAFENED_DESCRIPTOR = msg({
	message: 'Undeafen to play sounds.',
	comment: 'Notice in the soundboard panel while the user is deafened (by themselves or by a moderator).',
});
const COOLDOWN_DESCRIPTOR = msg({
	message: 'Slow down! You can play another sound in {seconds, plural, one {# second} other {# seconds}}.',
	comment: 'Notice in the soundboard panel after the user hit the soundboard rate limit. {seconds} counts down.',
});
const SOUNDBOARD_SOUNDS_OFF_DESCRIPTOR = msg({
	message: "Soundboard sounds are turned off, so you won't hear sounds others play.",
	comment:
		'Hint in the soundboard panel when the user disabled hearing soundboard sounds in Voice & Video settings. They can still play sounds for others.',
});
const COULD_NOT_PLAY_SOUND_DESCRIPTOR = msg({
	message: "Couldn't play that sound. Try again.",
	comment: 'Error toast when sending a soundboard sound to the voice channel fails.',
});

type SoundboardBlockReason = 'permission' | 'speak' | 'deafened' | 'muted' | 'cooldown';

const BLOCK_REASON_DESCRIPTORS: Record<Exclude<SoundboardBlockReason, 'cooldown'>, MessageDescriptor> = {
	permission: NO_SOUNDBOARD_PERMISSION_DESCRIPTOR,
	speak: NO_SPEAK_PERMISSION_DESCRIPTOR,
	deafened: DEAFENED_DESCRIPTOR,
	muted: MUTED_DESCRIPTOR,
};

interface SoundboardSection {
	key: string;
	guildId: string | null;
	title: string;
	icon: React.ReactNode;
	sounds: ReadonlyArray<SoundboardSound>;
}

function matchesQuery(sound: SoundboardSound, query: string): boolean {
	if (!query) return true;
	return sound.name.toLowerCase().includes(query) || (sound.emojiName?.toLowerCase().includes(query) ?? false);
}

function getSoundKey(sound: SoundboardSound): string {
	return `${sound.guildId ?? 'default'}:${sound.soundId}`;
}

function useCooldownRemainingMs(): number {
	const cooldownUntil = GuildSoundboard.sendCooldownUntil;
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (cooldownUntil <= Date.now()) return;
		setNow(Date.now());
		const interval = setInterval(() => {
			const current = Date.now();
			setNow(current);
			if (current >= cooldownUntil) clearInterval(interval);
		}, 250);
		return () => clearInterval(interval);
	}, [cooldownUntil]);
	return Math.max(0, cooldownUntil - now);
}

function getBlockNotice(i18n: I18n, reason: SoundboardBlockReason | null, cooldownMs: number): string | null {
	if (reason == null) return null;
	if (reason === 'cooldown') {
		return i18n._(COOLDOWN_DESCRIPTOR, {seconds: Math.max(1, Math.ceil(cooldownMs / 1000))});
	}
	return i18n._(BLOCK_REASON_DESCRIPTORS[reason]);
}

interface SoundboardSoundTileProps {
	sound: SoundboardSound;
	disabled: boolean;
	onSend: (sound: SoundboardSound) => void;
	onPreview: (sound: SoundboardSound) => void;
}

const SoundboardSoundTile = observer(function SoundboardSoundTile({
	sound,
	disabled,
	onSend,
	onPreview,
}: SoundboardSoundTileProps) {
	const {i18n} = useLingui();
	const unavailable = !sound.available;
	const sendDisabled = disabled || unavailable;
	const isFavorite = SoundboardFavorites.isFavorite(sound);
	const favoriteLabel = i18n._(isFavorite ? REMOVE_FROM_FAVORITES_DESCRIPTOR : ADD_TO_FAVORITES_DESCRIPTOR);
	const handleToggleFavorite = () => SoundboardFavorites.toggleFavorite(sound);
	const handleContextMenu = (event: React.MouseEvent) => {
		ContextMenuCommands.openFromEvent(event, () => (
			<MenuGroup data-flx="voice.soundboard.soundboard-picker.sound-tile.context-menu.menu-group">
				<MenuItem
					icon={
						<StarIcon
							className={menuItemStyles.iconSmall}
							weight={isFavorite ? 'fill' : 'bold'}
							data-flx="voice.soundboard.soundboard-picker.sound-tile.context-menu.star-icon"
						/>
					}
					onClick={handleToggleFavorite}
					data-flx="voice.soundboard.soundboard-picker.sound-tile.context-menu.menu-item.toggle-favorite"
				>
					{favoriteLabel}
				</MenuItem>
			</MenuGroup>
		));
	};
	const tile = (
		<div
			className={clsx(styles.soundTile, sendDisabled && styles.soundTileDisabled)}
			role="group"
			aria-label={sound.name}
			onContextMenu={handleContextMenu}
			data-flx="voice.soundboard.soundboard-picker.sound-tile"
		>
			<FocusRing offset={-2} data-flx="voice.soundboard.soundboard-picker.sound-tile.focus-ring">
				<button
					type="button"
					className={styles.soundButton}
					onClick={() => onSend(sound)}
					disabled={sendDisabled}
					aria-label={i18n._(PLAY_SOUND_DESCRIPTOR, {name: sound.name})}
					data-flx="voice.soundboard.soundboard-picker.sound-tile.sound-button.send"
				>
					<SoundboardEmoji
						emojiId={sound.emojiId}
						emojiName={sound.emojiName}
						size={20}
						data-flx="voice.soundboard.soundboard-picker.sound-tile.soundboard-emoji"
					/>
					<span className={styles.soundName} data-flx="voice.soundboard.soundboard-picker.sound-tile.sound-name">
						{sound.name}
					</span>
				</button>
			</FocusRing>
			<div className={styles.tileActions} data-flx="voice.soundboard.soundboard-picker.sound-tile.actions">
				{!unavailable && (
					<Tooltip
						text={i18n._(PREVIEW_SOUND_DESCRIPTOR, {name: sound.name})}
						data-flx="voice.soundboard.soundboard-picker.sound-tile.preview-tooltip"
					>
						<FocusRing offset={-2} data-flx="voice.soundboard.soundboard-picker.sound-tile.preview-focus-ring">
							<button
								type="button"
								className={styles.tileActionButton}
								onClick={() => onPreview(sound)}
								aria-label={i18n._(PREVIEW_SOUND_DESCRIPTOR, {name: sound.name})}
								data-flx="voice.soundboard.soundboard-picker.sound-tile.preview-button.preview"
							>
								<PlayIcon
									weight="fill"
									size={remFromPx(12)}
									data-flx="voice.soundboard.soundboard-picker.sound-tile.play-icon"
								/>
							</button>
						</FocusRing>
					</Tooltip>
				)}
				<Tooltip text={favoriteLabel} data-flx="voice.soundboard.soundboard-picker.sound-tile.favorite-tooltip">
					<FocusRing offset={-2} data-flx="voice.soundboard.soundboard-picker.sound-tile.favorite-focus-ring">
						<button
							type="button"
							className={clsx(styles.tileActionButton, isFavorite && styles.tileActionButtonActive)}
							onClick={handleToggleFavorite}
							aria-label={favoriteLabel}
							aria-pressed={isFavorite}
							data-flx="voice.soundboard.soundboard-picker.sound-tile.favorite-button.toggle"
						>
							<StarIcon
								weight={isFavorite ? 'fill' : 'bold'}
								size={remFromPx(12)}
								data-flx="voice.soundboard.soundboard-picker.sound-tile.star-icon"
							/>
						</button>
					</FocusRing>
				</Tooltip>
			</div>
		</div>
	);
	if (!unavailable) return tile;
	return (
		<Tooltip
			text={i18n._(SOUND_UNAVAILABLE_DESCRIPTOR)}
			data-flx="voice.soundboard.soundboard-picker.sound-tile.unavailable-tooltip"
		>
			{tile}
		</Tooltip>
	);
});

interface SoundboardPickerProps {
	channelId: string;
	guildId: string;
	onClose?: () => void;
	className?: string;
	autoFocusSearch?: boolean;
}

export const SoundboardPicker = observer(function SoundboardPicker({
	channelId,
	guildId,
	onClose,
	className,
	autoFocusSearch = false,
}: SoundboardPickerProps) {
	const {i18n} = useLingui();
	const [query, setQuery] = useState('');
	const normalizedQuery = query.trim().toLowerCase();
	const cooldownMs = useCooldownRemainingMs();
	const canUseSoundboard = Permission.can(Permissions.USE_SOUNDBOARD, {channelId});
	const canSpeak = Permission.can(Permissions.SPEAK, {channelId});
	const canUseExternalSounds = Permission.can(Permissions.USE_EXTERNAL_SOUNDS, {channelId});
	const canCreateExpressions = Permission.can(Permissions.CREATE_EXPRESSIONS, {guildId});
	const audioState = getEffectiveAudioState();
	const otherGuilds = useMemo(
		() => (canUseExternalSounds ? GuildList.guilds.filter((guild) => guild.id !== guildId) : []),
		[canUseExternalSounds, guildId, GuildList.guilds],
	);
	const currentGuildStatus = GuildSoundboard.getGuildLoadStatus(guildId);
	// Favorites from communities the user left are skipped; ones from other communities need Use external sounds.
	const favoriteKeys = SoundboardFavorites.getFavoriteKeys().filter(
		(favorite) =>
			favorite.guildId == null ||
			favorite.guildId === guildId ||
			(canUseExternalSounds && Guilds.getGuild(favorite.guildId) != null),
	);
	const otherGuildIdsToLoad = [
		...new Set([
			...otherGuilds.map((guild) => guild.id),
			...favoriteKeys.flatMap((favorite) =>
				favorite.guildId != null && favorite.guildId !== guildId ? [favorite.guildId] : [],
			),
		]),
	]
		.filter((id) => GuildSoundboard.getGuildLoadStatus(id) == null)
		.join(',');

	useEffect(() => {
		void GuildSoundboard.loadDefaults();
	}, []);
	useEffect(() => {
		if (currentGuildStatus == null) void GuildSoundboard.loadGuild(guildId);
	}, [guildId, currentGuildStatus]);
	useEffect(() => {
		if (otherGuildIdsToLoad) void GuildSoundboard.loadGuilds(otherGuildIdsToLoad.split(','));
	}, [otherGuildIdsToLoad]);

	let blockReason: SoundboardBlockReason | null = null;
	if (!canUseSoundboard) blockReason = 'permission';
	else if (!canSpeak) blockReason = 'speak';
	else if (audioState.effectiveDeaf) blockReason = 'deafened';
	else if (audioState.effectiveMute) blockReason = 'muted';
	else if (cooldownMs > 0) blockReason = 'cooldown';
	const blockNotice = getBlockNotice(i18n, blockReason, cooldownMs);
	const soundsDisabled = blockReason != null;

	const handleSend = useCallback(
		async (sound: SoundboardSound) => {
			if (soundsDisabled) return;
			const result = await SoundboardCommands.send(channelId, sound);
			if (!result.ok && result.retryAfterMs == null) {
				ToastCommands.createToast({type: 'error', children: i18n._(COULD_NOT_PLAY_SOUND_DESCRIPTOR)});
			}
		},
		[channelId, soundsDisabled, i18n],
	);
	const handlePreview = useCallback((sound: SoundboardSound) => {
		void SoundboardCommands.preview(sound);
	}, []);
	const openSoundboardSettings = useCallback(() => {
		onClose?.();
		ModalCommands.push(
			modal(() => (
				<GuildSettingsModal
					guildId={guildId}
					initialTab="soundboard"
					data-flx="voice.soundboard.soundboard-picker.open-soundboard-settings.guild-settings-modal"
				/>
			)),
		);
	}, [guildId, onClose]);

	const sections: Array<SoundboardSection> = [];
	const favoriteSounds: Array<SoundboardSound> = [];
	for (const favorite of favoriteKeys) {
		const sound = GuildSoundboard.getSound(favorite.guildId, favorite.soundId);
		if (sound && matchesQuery(sound, normalizedQuery)) favoriteSounds.push(sound);
	}
	sections.push({
		key: 'favorites',
		guildId: null,
		title: i18n._(FAVORITES_DESCRIPTOR),
		icon: (
			<StarIcon
				size={remFromPx(16)}
				weight="fill"
				aria-hidden="true"
				className={styles.sectionGuildIcon}
				data-flx="voice.soundboard.soundboard-picker.favorites-icon"
			/>
		),
		sounds: favoriteSounds,
	});
	const currentGuild = Guilds.getGuild(guildId);
	if (currentGuild) {
		sections.push({
			key: currentGuild.id,
			guildId: currentGuild.id,
			title: currentGuild.name,
			icon: (
				<GuildIcon
					id={currentGuild.id}
					name={currentGuild.name}
					icon={currentGuild.icon}
					sizePx={16}
					className={styles.sectionGuildIcon}
					data-flx="voice.soundboard.soundboard-picker.current-guild-icon"
				/>
			),
			sounds: GuildSoundboard.getGuildSounds(currentGuild.id).filter((sound) => matchesQuery(sound, normalizedQuery)),
		});
	}
	for (const guild of otherGuilds) {
		const sounds = GuildSoundboard.getGuildSounds(guild.id).filter((sound) => matchesQuery(sound, normalizedQuery));
		if (sounds.length === 0) continue;
		sections.push({
			key: guild.id,
			guildId: guild.id,
			title: guild.name,
			icon: (
				<GuildIcon
					id={guild.id}
					name={guild.name}
					icon={guild.icon}
					sizePx={16}
					className={styles.sectionGuildIcon}
					data-flx="voice.soundboard.soundboard-picker.other-guild-icon"
				/>
			),
			sounds,
		});
	}
	sections.push({
		key: 'default',
		guildId: null,
		title: i18n._(DEFAULT_SOUNDS_DESCRIPTOR),
		icon: null,
		sounds: GuildSoundboard.defaultSounds.filter((sound) => matchesQuery(sound, normalizedQuery)),
	});
	const hasAnyMatch = sections.some((section) => section.sounds.length > 0);

	const renderCurrentGuildPlaceholder = () => {
		if (currentGuildStatus == null || currentGuildStatus === 'pending') {
			return (
				<div className={styles.sectionStatus} data-flx="voice.soundboard.soundboard-picker.section-status.loading">
					<Spinner size="small" data-flx="voice.soundboard.soundboard-picker.spinner" />
				</div>
			);
		}
		if (currentGuildStatus === 'error') {
			return (
				<div className={styles.sectionStatus} data-flx="voice.soundboard.soundboard-picker.section-status.error">
					<WarningCircleIcon
						size={remFromPx(16)}
						weight="fill"
						aria-hidden="true"
						data-flx="voice.soundboard.soundboard-picker.warning-circle-icon"
					/>
					<span data-flx="voice.soundboard.soundboard-picker.section-status-text">
						{i18n._(COULD_NOT_LOAD_SOUNDS_DESCRIPTOR)}
					</span>
					<button
						type="button"
						className={styles.linkButton}
						onClick={() => void GuildSoundboard.loadGuild(guildId, true)}
						data-flx="voice.soundboard.soundboard-picker.link-button.retry"
					>
						{i18n._(TRY_AGAIN_DESCRIPTOR)}
					</button>
				</div>
			);
		}
		if (normalizedQuery) return null;
		return (
			<div className={styles.sectionStatus} data-flx="voice.soundboard.soundboard-picker.section-status.empty">
				<span data-flx="voice.soundboard.soundboard-picker.section-status-text--2">
					{i18n._(NO_COMMUNITY_SOUNDS_DESCRIPTOR)}
				</span>
				{canCreateExpressions && (
					<button
						type="button"
						className={styles.linkButton}
						onClick={openSoundboardSettings}
						data-flx="voice.soundboard.soundboard-picker.link-button.upload"
					>
						{i18n._(UPLOAD_SOUND_DESCRIPTOR)}
					</button>
				)}
			</div>
		);
	};

	return (
		<div className={clsx(styles.picker, className)} data-flx="voice.soundboard.soundboard-picker.picker">
			<div className={styles.header} data-flx="voice.soundboard.soundboard-picker.header">
				<Input
					type="text"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder={i18n._(SEARCH_SOUNDS_DESCRIPTOR)}
					aria-label={i18n._(SEARCH_SOUNDS_DESCRIPTOR)}
					autoFocus={autoFocusSearch}
					leftIcon={
						<MagnifyingGlassIcon
							size={remFromPx(16)}
							weight="bold"
							data-flx="voice.soundboard.soundboard-picker.magnifying-glass-icon"
						/>
					}
					data-flx="voice.soundboard.soundboard-picker.search-input.set-query.text"
				/>
				{blockNotice && (
					<p className={styles.notice} role="status" data-flx="voice.soundboard.soundboard-picker.notice">
						{blockNotice}
					</p>
				)}
				{!blockNotice && !VoiceSettings.getSoundboardSoundsEnabled() && (
					<p className={styles.hint} data-flx="voice.soundboard.soundboard-picker.hint">
						<SpeakerSlashIcon
							size={remFromPx(14)}
							weight="fill"
							aria-hidden="true"
							data-flx="voice.soundboard.soundboard-picker.speaker-slash-icon"
						/>
						{i18n._(SOUNDBOARD_SOUNDS_OFF_DESCRIPTOR)}
					</p>
				)}
			</div>
			<Scroller className={styles.scroller} fade={false} data-flx="voice.soundboard.soundboard-picker.scroller">
				<div className={styles.sections} data-flx="voice.soundboard.soundboard-picker.sections">
					{sections.map((section) => {
						const isCurrentGuild = section.guildId === guildId;
						if (section.sounds.length === 0 && !isCurrentGuild) return null;
						return (
							<section
								key={section.key}
								className={styles.section}
								aria-label={section.title}
								data-flx="voice.soundboard.soundboard-picker.section"
							>
								<h3 className={styles.sectionTitle} data-flx="voice.soundboard.soundboard-picker.section-title">
									{section.icon}
									<span
										className={styles.sectionTitleText}
										data-flx="voice.soundboard.soundboard-picker.section-title-text"
									>
										{section.title}
									</span>
									{isCurrentGuild && canCreateExpressions && section.sounds.length > 0 && (
										<Tooltip
											text={i18n._(UPLOAD_SOUND_DESCRIPTOR)}
											data-flx="voice.soundboard.soundboard-picker.section-upload-tooltip"
										>
											<FocusRing offset={-2} data-flx="voice.soundboard.soundboard-picker.section-upload-focus-ring">
												<button
													type="button"
													className={styles.sectionAction}
													onClick={openSoundboardSettings}
													aria-label={i18n._(UPLOAD_SOUND_DESCRIPTOR)}
													data-flx="voice.soundboard.soundboard-picker.section-action.upload"
												>
													<PlusIcon
														size={remFromPx(14)}
														weight="bold"
														data-flx="voice.soundboard.soundboard-picker.plus-icon"
													/>
												</button>
											</FocusRing>
										</Tooltip>
									)}
								</h3>
								{section.sounds.length > 0 ? (
									<div className={styles.grid} data-flx="voice.soundboard.soundboard-picker.grid">
										{section.sounds.map((sound) => (
											<SoundboardSoundTile
												key={getSoundKey(sound)}
												sound={sound}
												disabled={soundsDisabled}
												onSend={handleSend}
												onPreview={handlePreview}
												data-flx="voice.soundboard.soundboard-picker.soundboard-sound-tile"
											/>
										))}
									</div>
								) : (
									renderCurrentGuildPlaceholder()
								)}
							</section>
						);
					})}
					{normalizedQuery && !hasAnyMatch && (
						<p className={styles.emptySearch} data-flx="voice.soundboard.soundboard-picker.empty-search">
							{i18n._(NO_SOUNDS_FOUND_DESCRIPTOR)}
						</p>
					)}
				</div>
			</Scroller>
		</div>
	);
});
