// SPDX-License-Identifier: AGPL-3.0-or-later

import styles from '@app/features/app/components/layout/ChannelItem.module.css';
import {ChannelNameText} from '@app/features/channel/components/channel_name/ChannelNameText';
import {useTextOverflow} from '@app/features/ui/hooks/useTextOverflow';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import {channelNamePlainText} from '@fluxer/schema/src/primitives/ChannelNameEmoji';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useRef} from 'react';

interface ChannelItemContentProps {
	icon?: React.ReactNode;
	name: string;
	actions?: React.ReactNode;
	isCategory?: boolean;
	nameClassName?: string;
	subtitle?: string | null;
	subtitleRef?: React.Ref<HTMLSpanElement>;
	isHovering?: boolean;
}

export const ChannelItemContent: React.FC<ChannelItemContentProps> = observer(
	({icon, name, actions, isCategory = false, nameClassName, subtitle, subtitleRef, isHovering}) => {
		const plainName = channelNamePlainText(name);
		const nameRef = useRef<HTMLSpanElement>(null);
		const isNameOverflowing = useTextOverflow(nameRef, {content: name});
		if (isCategory) {
			return (
				<>
					<div
						className={styles.categoryContent}
						aria-hidden="true"
						data-flx="app.channel-item-content.category-content"
					>
						<Tooltip text={isNameOverflowing && plainName ? plainName : ''} data-flx="app.channel-item-content.tooltip">
							<span
								ref={nameRef}
								className={clsx(styles.categoryName, nameClassName)}
								data-flx="app.channel-item-content.category-name"
							>
								<ChannelNameText
									name={name}
									isHovering={isHovering}
									data-flx="app.channel-item-content.category-name-text"
								/>
							</span>
						</Tooltip>
					</div>
					{actions && (
						<div className={styles.channelItemActions} data-flx="app.channel-item-content.channel-item-actions">
							{actions}
						</div>
					)}
				</>
			);
		}
		const nameNode = (
			<Tooltip text={isNameOverflowing && plainName ? plainName : ''} data-flx="app.channel-item-content.tooltip--3">
				<span
					ref={nameRef}
					className={clsx(styles.channelName, nameClassName)}
					aria-hidden="true"
					data-flx="app.channel-item-content.channel-name"
				>
					<ChannelNameText name={name} isHovering={isHovering} data-flx="app.channel-item-content.channel-name-text" />
				</span>
			</Tooltip>
		);
		return (
			<>
				{icon && (
					<Tooltip text={plainName} data-flx="app.channel-item-content.tooltip--2">
						<div aria-hidden="true" data-flx="app.channel-item-content.div">
							{icon}
						</div>
					</Tooltip>
				)}
				{subtitle ? (
					<span className={styles.channelNameStack} data-flx="app.channel-item-content.channel-name-stack">
						{nameNode}
						<span
							ref={subtitleRef}
							className={styles.channelSubtitle}
							title={subtitle}
							data-flx="app.channel-item-content.subtitle"
						>
							{subtitle}
						</span>
					</span>
				) : (
					nameNode
				)}
				{actions && (
					<div className={styles.channelItemActions} data-flx="app.channel-item-content.channel-item-actions--2">
						{actions}
					</div>
				)}
			</>
		);
	},
);
