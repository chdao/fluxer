// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {acceptInvite, createChannel, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted, sendMessage} from '@app/api/message/tests/MessageTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {GatewayIdentifyFlags} from '@fluxer/constants/src/GatewayConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

interface DiscoveryResponse {
	features: {
		member_cosmetics?: boolean;
		presence_activities?: boolean;
		unread_counts?: boolean;
	};
}

interface SessionData {
	enabled_gateway_features?: Array<string>;
	disabled_gateway_features?: Array<string>;
	read_states?: Array<{id: string; unread_count?: number}>;
}

describe('unread counts capability', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	async function sessionReady(extra: Record<string, unknown> = {}, existing?: TestAccount): Promise<SessionData> {
		const account = existing ?? (await createTestAccount(harness));
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', token: account.token, version: 1, ip: '127.0.0.1', ...extra})
			.expect(200)
			.execute();
		return response.data;
	}

	it('well_known_advertises_unread_counts', async () => {
		const response = await createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
		expect(response.features.unread_counts).toBe(true);
		expect(response.features.member_cosmetics).toBe(true);
		expect(response.features.presence_activities).toBe(true);
	});

	it('session_data_opts_in_to_unread_counts_last', async () => {
		// The gateway lists `unread_counts` in READY only when the API's session data names it, so a gateway newer
		// than the API never advertises counts the API cannot give.
		// Opt-ins are appended: unread counts came after the community banner switches, and preset banners after it.
		const features = (await sessionReady()).enabled_gateway_features ?? [];
		expect(features.indexOf('unread_counts')).toBe(features.indexOf('nameplate_switches_external') + 1);
		expect(features.at(-1)).toBe('preset_banners');
	});

	it('session_rpc_accepts_unread_counts_capable', async () => {
		const data = await sessionReady({unread_counts_capable: true});
		expect(data.enabled_gateway_features).toContain('unread_counts');
	});

	it('identify_bit_is_30', () => {
		expect(GatewayIdentifyFlags.UNREAD_COUNTS).toBe(1 << 30);
	});

	async function limitAdmin(): Promise<TestAccount> {
		return setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
	}

	/**
	 * Runs `body` with `feature_unread_counts` at 0 in every rule and in one rule matching everyone, then restores the
	 * limits. With `onForTrait`, a last rule raises it to 1 again for users with that trait.
	 */
	async function withUnreadCountsOff(body: () => Promise<void>, onForTrait?: string): Promise<void> {
		const admin = await limitAdmin();
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (
			rules: LimitConfigSnapshot['rules'],
			traitDefinitions: LimitConfigSnapshot['traitDefinitions'] = current.limit_config.traitDefinitions,
		) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions, rules}})
				.expect(200)
				.execute();
		};
		const off = current.limit_config.rules.map((rule) => ({
			...rule,
			limits: {...rule.limits, feature_unread_counts: 0},
		}));
		const traitRule = onForTrait
			? [{id: 'unread_counts_on', filters: {traits: [onForTrait]}, limits: {feature_unread_counts: 1}}]
			: [];
		const traitDefinitions = onForTrait
			? [...new Set([...current.limit_config.traitDefinitions, onForTrait])]
			: current.limit_config.traitDefinitions;
		await write(
			[...off, {id: 'unread_counts_off', limits: {feature_unread_counts: 0}}, ...traitRule],
			traitDefinitions,
		);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules);
		}
	}

	/** A member with an unread channel: they read the first of three messages. */
	async function unreadMember(): Promise<{member: TestAccount; channelId: string}> {
		const owner = await createTestAccount(harness);
		const member = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'unread switch');
		const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
		await ensureSessionStarted(harness, owner.token);
		await ensureSessionStarted(harness, member.token);
		const channel = await createChannel(harness, owner.token, guild.id, 'general');
		const first = await sendMessage(harness, owner.token, channel.id, 'one');
		await sendMessage(harness, owner.token, channel.id, 'two');
		await sendMessage(harness, owner.token, channel.id, 'three');
		await createBuilder(harness, member.token)
			.post('/read-states/ack')
			.body({read_states: [{channel_id: channel.id, message_id: first.id}]})
			.expect(200)
			.execute();
		return {member, channelId: channel.id};
	}

	async function route(account: TestAccount, path = '/read-states/unread-counts') {
		const {response, text} = await createBuilder(harness, account.token)
			.post(path)
			.body({channel_ids: ['1']})
			.executeRaw();
		return {status: response.status, text};
	}

	async function readyCount(account: TestAccount, channelId: string): Promise<number | undefined> {
		const data = await sessionReady({unread_counts_capable: true}, account);
		return data.read_states?.find((row) => row.id === channelId)?.unread_count;
	}

	it('off_for_everyone_hides_the_capability_the_ready_counts_and_the_route', async () => {
		const {member, channelId} = await unreadMember();
		expect(await readyCount(member, channelId)).toBe(2);
		expect((await route(member)).status).toBe(200);

		await withUnreadCountsOff(async () => {
			const discovery = await createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
			expect(discovery.features.unread_counts).toBe(false);
			const session = await sessionReady({unread_counts_capable: true}, member);
			expect(session.disabled_gateway_features).toContain('unread_counts');
			expect(session.read_states?.find((row) => row.id === channelId)).not.toHaveProperty('unread_count');
			// The route answers as an unknown route does.
			expect(await route(member)).toEqual(await route(member, '/read-states/unread-counts-no-such-route'));
			expect((await route(member)).status).toBe(404);
		});

		const discovery = await createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
		expect(discovery.features.unread_counts).toBe(true);
		expect(await readyCount(member, channelId)).toBe(2);
		expect((await sessionReady({}, member)).disabled_gateway_features ?? []).not.toContain('unread_counts');
	});

	it('off_for_a_user_while_on_for_others', async () => {
		const off = await unreadMember();
		const on = await unreadMember();
		const admin = await limitAdmin();
		await createBuilder(harness, admin.token)
			.put(`/admin/users/${on.member.userId}/traits`)
			.body({traits: ['unread']})
			.expect(200)
			.execute();

		await withUnreadCountsOff(async () => {
			const discovery = await createBuilderWithoutAuth<DiscoveryResponse>(harness).get('/.well-known/fluxer').execute();
			expect(discovery.features.unread_counts, 'someone may still use it').toBe(true);
			expect((await sessionReady({}, off.member)).disabled_gateway_features).toContain('unread_counts');
			expect(await readyCount(off.member, off.channelId)).toBeUndefined();
			expect((await route(off.member)).status).toBe(404);
			expect((await sessionReady({}, on.member)).disabled_gateway_features ?? []).not.toContain('unread_counts');
			expect(await readyCount(on.member, on.channelId)).toBe(2);
			expect((await route(on.member)).status).toBe(200);
		}, 'unread');
	});
});
