// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, GuildID} from '@app/api/BrandedTypes';
import type {Channel} from '@app/api/models/Channel';
import type {Guild} from '@app/api/models/Guild';
import type {User} from '@app/api/models/User';
import type {HonoEnv} from '@app/api/types/HonoEnv';
import type {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';
import {createMiddleware} from 'hono/factory';

export interface RequestCache {
	userPartials: Map<bigint, UserPartialResponse>;
	messageMentionChannels: Map<string, Array<{id: string; name: string; type: number}>>;
	channels: Map<ChannelID, Channel | null>;
	guilds: Map<GuildID, Guild>;
	/** Whether a member's cosmetics may be shown (`feature_member_cosmetics`), per user id. */
	memberCosmeticsAllowed: Map<bigint, Promise<boolean>>;
	/** Members' users read for their cosmetics (the feature and the personal banner limit), per user id. */
	memberCosmeticsUsers: Map<bigint, Promise<User | null>>;
	/** Guilds read for their members' cosmetics (name banner flags and blocklist), per guild id. Never taken. */
	memberCosmeticsGuilds: Map<GuildID, Promise<Guild | null>>;
	takeChannel(channelId: ChannelID): Channel | null | undefined;
	takeGuild(guildId: GuildID): Guild | undefined;
	clear(): void;
}

class RequestCacheImpl implements RequestCache {
	userPartials = new Map<bigint, UserPartialResponse>();
	messageMentionChannels = new Map<string, Array<{id: string; name: string; type: number}>>();
	channels = new Map<ChannelID, Channel | null>();
	guilds = new Map<GuildID, Guild>();
	memberCosmeticsAllowed = new Map<bigint, Promise<boolean>>();
	memberCosmeticsUsers = new Map<bigint, Promise<User | null>>();
	memberCosmeticsGuilds = new Map<GuildID, Promise<Guild | null>>();

	takeChannel(channelId: ChannelID): Channel | null | undefined {
		if (!this.channels.has(channelId)) {
			return undefined;
		}
		const channel = this.channels.get(channelId) ?? null;
		this.channels.delete(channelId);
		return channel;
	}

	takeGuild(guildId: GuildID): Guild | undefined {
		const guild = this.guilds.get(guildId);
		if (guild === undefined) {
			return undefined;
		}
		this.guilds.delete(guildId);
		return guild;
	}

	clear(): void {
		this.userPartials.clear();
		this.messageMentionChannels.clear();
		this.channels.clear();
		this.guilds.clear();
		this.memberCosmeticsAllowed.clear();
		this.memberCosmeticsUsers.clear();
		this.memberCosmeticsGuilds.clear();
	}
}

export const RequestCacheMiddleware = createMiddleware<HonoEnv>(async (ctx, next) => {
	const requestCache: RequestCache = new RequestCacheImpl();
	ctx.set('requestCache', requestCache);
	try {
		await next();
	} finally {
		requestCache.clear();
	}
});

export function createRequestCache(): RequestCache {
	return new RequestCacheImpl();
}
