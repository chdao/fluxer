// SPDX-License-Identifier: AGPL-3.0-or-later

import type {PopoutPosition} from '@app/features/ui/popover';
import {Popout} from '@app/features/ui/popover/PopoverPopout';
import {SoundboardPopout} from '@app/features/voice/components/SoundboardPopout';
import SoundboardPopoutAnchors, {
	type SoundboardPopoutAnchorKind,
} from '@app/features/voice/state/SoundboardPopoutAnchors';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useEffect} from 'react';

interface SoundboardPopoutTriggerProps {
	anchor: SoundboardPopoutAnchorKind;
	channelId: string;
	guildId: string;
	position: PopoutPosition;
	tooltip?: string | (() => React.ReactNode);
	children: React.ReactElement;
}

export const SoundboardPopoutTrigger = observer(function SoundboardPopoutTrigger({
	anchor,
	channelId,
	guildId,
	position,
	tooltip,
	children,
}: SoundboardPopoutTriggerProps) {
	useEffect(() => SoundboardPopoutAnchors.register(anchor), [anchor]);
	const ownsToggle = SoundboardPopoutAnchors.ownsToggle(anchor);
	return (
		<Popout
			position={position}
			offsetMainAxis={8}
			tooltip={tooltip}
			subscribeTo={ownsToggle ? 'SOUNDBOARD_TOGGLE' : undefined}
			render={({onClose}) => (
				<SoundboardPopout
					channelId={channelId}
					guildId={guildId}
					onClose={onClose}
					data-flx="voice.soundboard.soundboard-popout-trigger.soundboard-popout"
				/>
			)}
			data-flx="voice.soundboard.soundboard-popout-trigger.popout"
		>
			{children}
		</Popout>
	);
});
