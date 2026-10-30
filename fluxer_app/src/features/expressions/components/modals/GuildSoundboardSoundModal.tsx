// SPDX-License-Identifier: AGPL-3.0-or-later

import {GenericErrorModal} from '@app/features/app/components/alerts/GenericErrorModal';
import * as Modal from '@app/features/app/components/dialogs/Modal';
import {useFormSubmit} from '@app/features/app/hooks/useFormSubmit';
import {EmojiPickerPopout} from '@app/features/emoji/components/popouts/EmojiPickerPopout';
import type {FlatEmoji, UnicodeEmoji} from '@app/features/emoji/types/EmojiTypes';
import styles from '@app/features/expressions/components/modals/GuildSoundboardSoundModal.module.css';
import {CREATE_DESCRIPTOR} from '@app/features/i18n/utils/CommonMessageDescriptors';
import {toReactionEmoji} from '@app/features/messaging/utils/ReactionUtils';
import {HttpError} from '@app/features/platform/types/EndpointError';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {readBlobAsDataUrl} from '@app/features/platform/utils/BlobDataUrl';
import {Button} from '@app/features/ui/button/Button';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {Form} from '@app/features/ui/components/form/Form';
import {Input} from '@app/features/ui/components/form/FormInput';
import {Slider} from '@app/features/ui/components/Slider';
import {Popout} from '@app/features/ui/popover/PopoverPopout';
import {formatRoundedPercentage} from '@app/features/ui/utils/PercentageFormatting';
import * as SoundboardCommands from '@app/features/voice/commands/SoundboardCommands';
import {SoundboardEmoji} from '@app/features/voice/components/soundboard/SoundboardEmoji';
import SoundboardPlaybackEngine from '@app/features/voice/engine/SoundboardPlaybackEngine';
import type {SoundboardSound} from '@app/features/voice/utils/SoundboardSounds';
import * as FormUtils from '@app/lib/forms';
import {
	SOUNDBOARD_SOUND_DEFAULT_VOLUME,
	SOUNDBOARD_SOUND_NAME_MAX_LENGTH,
	SOUNDBOARD_SOUND_NAME_MIN_LENGTH,
} from '@fluxer/constants/src/SoundboardConstants';
import {msg} from '@lingui/core/macro';
import {Trans, useLingui} from '@lingui/react/macro';
import {PlayIcon} from '@phosphor-icons/react';
import {observer} from 'mobx-react-lite';
import {useCallback, useEffect, useState} from 'react';
import {useForm} from 'react-hook-form';

const ADD_SOUND_DESCRIPTOR = msg({
	message: 'Add sound',
	comment: 'Title of the modal that uploads a new soundboard sound to a community.',
});
const EDIT_SOUND_DESCRIPTOR = msg({
	message: 'Edit sound',
	comment: 'Title of the modal that edits an existing soundboard sound.',
});
const SOUND_NAME_DESCRIPTOR = msg({
	message: 'Sound name',
	comment: 'Form field label for the name of a soundboard sound.',
});
const SOUND_NAME_PLACEHOLDER_DESCRIPTOR = msg({
	message: 'Air horn',
	comment: 'Example placeholder for the soundboard sound name field.',
});
const NAME_IS_REQUIRED_DESCRIPTOR = msg({
	message: 'Name is required',
	comment: 'Form validation error shown when the name field is empty.',
});
const NAME_TOO_SHORT_DESCRIPTOR = msg({
	message: 'Name must be at least {min} characters',
	comment: 'Form validation error for a soundboard sound name that is too short. {min} is the minimum length.',
});
const NAME_TOO_LONG_DESCRIPTOR = msg({
	message: 'Name must be {max} characters or fewer',
	comment: 'Form validation error for a soundboard sound name that is too long. {max} is the maximum length.',
});
const RELATED_EMOJI_DESCRIPTOR = msg({
	message: 'Related emoji',
	comment: 'Form field label for the emoji shown next to a soundboard sound and when someone plays it.',
});
const CHOOSE_EMOJI_DESCRIPTOR = msg({
	message: 'Choose emoji',
	comment: 'Button that opens the emoji picker to pick the emoji of a soundboard sound.',
});
const REMOVE_EMOJI_DESCRIPTOR = msg({
	message: 'Remove emoji',
	comment: 'Button that clears the emoji of a soundboard sound.',
});
const SOUND_VOLUME_DESCRIPTOR = msg({
	message: 'Volume',
	context: 'soundboard-sound',
	comment: 'Slider label for the playback volume of a soundboard sound, applied for everyone who hears it.',
});
const PREVIEW_DESCRIPTOR = msg({
	message: 'Preview',
	comment: 'Button that plays the soundboard sound only for the current user.',
});
const COULD_NOT_SAVE_SOUND_DESCRIPTOR = msg({
	message: "Couldn't save this sound",
	comment: 'Title of the error modal shown when creating or updating a soundboard sound fails.',
});
const COULD_NOT_SAVE_SOUND_BODY_DESCRIPTOR = msg({
	message: 'Something went wrong while saving this sound. Try again in a moment.',
	comment: 'Body of the error modal shown when creating or updating a soundboard sound fails.',
});

const logger = new Logger('GuildSoundboardSoundModal');

type GuildSoundboardSoundModalProps =
	| {mode: 'create'; guildId: string; audio: Blob; durationMs: number; initialName: string}
	| {mode: 'edit'; guildId: string; sound: SoundboardSound};

interface FormInputs {
	name: string;
}

interface SoundEmoji {
	emojiId: string | null;
	emojiName: string | null;
}

export const GuildSoundboardSoundModal = observer(function GuildSoundboardSoundModal(
	props: GuildSoundboardSoundModalProps,
) {
	const {i18n} = useLingui();
	const {guildId} = props;
	const existing = props.mode === 'edit' ? props.sound : null;
	const [emoji, setEmoji] = useState<SoundEmoji>({
		emojiId: existing?.emojiId ?? null,
		emojiName: existing?.emojiName ?? null,
	});
	const [volumePercent, setVolumePercent] = useState(
		Math.round((existing?.volume ?? SOUNDBOARD_SOUND_DEFAULT_VOLUME) * 100),
	);
	const [audioUrl, setAudioUrl] = useState<string | null>(null);
	const form = useForm<FormInputs>({
		defaultValues: {name: existing?.name ?? (props.mode === 'create' ? props.initialName : '')},
	});
	const createAudio = props.mode === 'create' ? props.audio : null;
	useEffect(() => {
		if (!createAudio) return;
		const url = URL.createObjectURL(createAudio);
		setAudioUrl(url);
		return () => URL.revokeObjectURL(url);
	}, [createAudio]);
	const formatPercentage = useCallback((value: number) => formatRoundedPercentage(i18n.locale, value), [i18n.locale]);

	const handlePreview = useCallback(() => {
		const volume = volumePercent / 100;
		if (existing) {
			void SoundboardPlaybackEngine.preview({...existing, volume});
			return;
		}
		if (!audioUrl) return;
		void SoundboardPlaybackEngine.preview({
			soundId: audioUrl,
			guildId,
			url: audioUrl,
			volume,
			durationMs: props.mode === 'create' ? props.durationMs : 0,
		});
	}, [existing, audioUrl, guildId, volumePercent, props]);

	const handleEmojiSelect = useCallback((selected: FlatEmoji) => {
		if (selected.id) {
			// The API keeps emoji_name for Unicode emoji only; custom emoji are referenced by id alone.
			setEmoji({emojiId: selected.id, emojiName: null});
			return;
		}
		setEmoji({emojiId: null, emojiName: toReactionEmoji(selected as UnicodeEmoji).name});
	}, []);

	const onSubmit = useCallback(
		async (data: FormInputs) => {
			const name = data.name.trim();
			const volume = volumePercent / 100;
			try {
				if (props.mode === 'create') {
					await SoundboardCommands.create(guildId, {
						name,
						sound: await readBlobAsDataUrl(props.audio),
						volume,
						emojiId: emoji.emojiId,
						emojiName: emoji.emojiName,
					});
				} else {
					await SoundboardCommands.update(guildId, props.sound.soundId, {
						name,
						volume,
						emojiId: emoji.emojiId,
						emojiName: emoji.emojiName,
					});
				}
				ModalCommands.pop();
			} catch (error) {
				logger.error('Failed to save soundboard sound', error);
				if (error instanceof HttpError) {
					FormUtils.handleError(i18n, form, error, 'name');
					return;
				}
				ModalCommands.push(
					ModalCommands.modal(() => (
						<GenericErrorModal
							title={i18n._(COULD_NOT_SAVE_SOUND_DESCRIPTOR)}
							message={i18n._(COULD_NOT_SAVE_SOUND_BODY_DESCRIPTOR)}
							data-flx="expressions.guild-soundboard-sound-modal.save.generic-error-modal"
						/>
					)),
				);
			}
		},
		[props, guildId, emoji, volumePercent, form, i18n],
	);
	const {handleSubmit: handleSave} = useFormSubmit({form, onSubmit, defaultErrorField: 'name'});
	const isSubmitting = form.formState.isSubmitting;
	const hasEmoji = emoji.emojiId != null || emoji.emojiName != null;

	return (
		<Modal.Root size="small" centered data-flx="expressions.guild-soundboard-sound-modal.modal-root">
			<Modal.Header
				title={i18n._(props.mode === 'create' ? ADD_SOUND_DESCRIPTOR : EDIT_SOUND_DESCRIPTOR)}
				data-flx="expressions.guild-soundboard-sound-modal.modal-header"
			/>
			<Modal.Content data-flx="expressions.guild-soundboard-sound-modal.modal-content">
				<Form form={form} onSubmit={handleSave} data-flx="expressions.guild-soundboard-sound-modal.form.save">
					<div className={styles.formContainer} data-flx="expressions.guild-soundboard-sound-modal.form-container">
						<Input
							{...form.register('name', {
								required: i18n._(NAME_IS_REQUIRED_DESCRIPTOR),
								minLength: {
									value: SOUNDBOARD_SOUND_NAME_MIN_LENGTH,
									message: i18n._(NAME_TOO_SHORT_DESCRIPTOR, {min: SOUNDBOARD_SOUND_NAME_MIN_LENGTH}),
								},
								maxLength: {
									value: SOUNDBOARD_SOUND_NAME_MAX_LENGTH,
									message: i18n._(NAME_TOO_LONG_DESCRIPTOR, {max: SOUNDBOARD_SOUND_NAME_MAX_LENGTH}),
								},
							})}
							autoFocus={true}
							type="text"
							label={i18n._(SOUND_NAME_DESCRIPTOR)}
							placeholder={i18n._(SOUND_NAME_PLACEHOLDER_DESCRIPTOR)}
							maxLength={SOUNDBOARD_SOUND_NAME_MAX_LENGTH}
							error={form.formState.errors.name?.message}
							required={true}
							disabled={isSubmitting}
							data-flx="expressions.guild-soundboard-sound-modal.input.name"
						/>
						<div className={styles.field} data-flx="expressions.guild-soundboard-sound-modal.emoji-field">
							<span className={styles.label} data-flx="expressions.guild-soundboard-sound-modal.emoji-label">
								{i18n._(RELATED_EMOJI_DESCRIPTOR)}
							</span>
							<div className={styles.emojiRow} data-flx="expressions.guild-soundboard-sound-modal.emoji-row">
								<span className={styles.emojiPreview} data-flx="expressions.guild-soundboard-sound-modal.emoji-preview">
									<SoundboardEmoji
										emojiId={emoji.emojiId}
										emojiName={emoji.emojiName}
										size={24}
										data-flx="expressions.guild-soundboard-sound-modal.soundboard-emoji"
									/>
								</span>
								<Popout
									position="bottom-start"
									offsetMainAxis={8}
									render={({onClose}) => (
										<EmojiPickerPopout
											channelId={null}
											roleIconGuildId={guildId}
											handleSelect={handleEmojiSelect}
											onClose={onClose}
											data-flx="expressions.guild-soundboard-sound-modal.emoji-picker-popout"
										/>
									)}
									data-flx="expressions.guild-soundboard-sound-modal.popout"
								>
									<Button
										variant="secondary"
										small
										disabled={isSubmitting}
										data-flx="expressions.guild-soundboard-sound-modal.button.choose-emoji"
									>
										{i18n._(CHOOSE_EMOJI_DESCRIPTOR)}
									</Button>
								</Popout>
								{hasEmoji && (
									<Button
										variant="secondary"
										small
										onClick={() => setEmoji({emojiId: null, emojiName: null})}
										disabled={isSubmitting}
										data-flx="expressions.guild-soundboard-sound-modal.button.remove-emoji"
									>
										{i18n._(REMOVE_EMOJI_DESCRIPTOR)}
									</Button>
								)}
							</div>
						</div>
						<div className={styles.field} data-flx="expressions.guild-soundboard-sound-modal.volume-field">
							<div className={styles.volumeHeader} data-flx="expressions.guild-soundboard-sound-modal.volume-header">
								<span className={styles.label} data-flx="expressions.guild-soundboard-sound-modal.volume-label">
									{i18n._(SOUND_VOLUME_DESCRIPTOR)}
								</span>
								<Button
									variant="secondary"
									small
									onClick={handlePreview}
									disabled={props.mode === 'create' && !audioUrl}
									data-flx="expressions.guild-soundboard-sound-modal.button.preview"
								>
									<span
										className={styles.previewLabel}
										data-flx="expressions.guild-soundboard-sound-modal.preview-label"
									>
										<PlayIcon size={14} weight="fill" data-flx="expressions.guild-soundboard-sound-modal.play-icon" />
										{i18n._(PREVIEW_DESCRIPTOR)}
									</span>
								</Button>
							</div>
							<Slider
								value={volumePercent}
								defaultValue={volumePercent}
								factoryDefaultValue={Math.round(SOUNDBOARD_SOUND_DEFAULT_VOLUME * 100)}
								minValue={0}
								maxValue={100}
								step={1}
								markers={[0, 25, 50, 75, 100]}
								stickToMarkers={false}
								disabled={isSubmitting}
								onMarkerRender={formatPercentage}
								onValueRender={formatPercentage}
								onValueChange={setVolumePercent}
								data-flx="expressions.guild-soundboard-sound-modal.slider"
							/>
						</div>
					</div>
				</Form>
			</Modal.Content>
			<Modal.Footer data-flx="expressions.guild-soundboard-sound-modal.modal-footer">
				<Button
					variant="secondary"
					onClick={() => ModalCommands.pop()}
					disabled={isSubmitting}
					data-flx="expressions.guild-soundboard-sound-modal.button.cancel"
				>
					<Trans>Cancel</Trans>
				</Button>
				<Button
					onClick={handleSave}
					disabled={!form.watch('name')?.trim() || isSubmitting}
					submitting={isSubmitting}
					data-flx="expressions.guild-soundboard-sound-modal.button.save"
				>
					{props.mode === 'create' ? i18n._(CREATE_DESCRIPTOR) : <Trans>Save</Trans>}
				</Button>
			</Modal.Footer>
		</Modal.Root>
	);
});
