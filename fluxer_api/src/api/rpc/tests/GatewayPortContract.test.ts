// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The API's half of the gateway port's contract (`packages/constants/fixtures/gateway_port/README.md`): the feature
 * keys of a session RPC answer, and the session RPC request a gateway sends for a client with the unread counts
 * identify bit. The gateway's half reads the same files (`fluxer_gateway/test/fluxer_gateway/fork/
 * scenario_end_to_end_test.gleam`), so neither side can change the contract alone.
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createTestAccount, setUserACLs, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {acceptInvite, createChannel, createChannelInvite, createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {ensureSessionStarted, sendMessage} from '@app/api/message/tests/MessageTestUtils';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

const FIXTURES = resolve(__dirname, '../../../../../packages/constants/fixtures/gateway_port');

interface FeatureCase {
	name: string;
	limits: Record<string, number>;
	answer: {enabled_gateway_features?: Array<string>; disabled_gateway_features?: Array<string>};
	gateway_features: Array<string>;
}

interface SessionData {
	enabled_gateway_features?: Array<string>;
	disabled_gateway_features?: Array<string>;
	gateway_features?: Array<string>;
	read_states?: Array<{id: string; unread_count?: number}>;
}

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8')) as T;
}

const FEATURE_CASES = fixture<{cases: Array<FeatureCase>}>('session_answer_features.json').cases;
const UNREAD_REQUEST = fixture<Record<string, unknown>>('session_request_unread.json');

describe('gateway port contract', () => {
	let harness: ApiTestHarness;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	async function sessionAnswer(extra: Record<string, unknown> = {}, existing?: TestAccount): Promise<SessionData> {
		const account = existing ?? (await createTestAccount(harness));
		const response = await createBuilder<{data: SessionData}>(harness, '')
			.post('/test/rpc-session-init')
			.body({type: 'session', version: 1, ip: '127.0.0.1', ...extra, token: account.token})
			.expect(200)
			.execute();
		return response.data;
	}

	async function limitAdmin(): Promise<TestAccount> {
		return setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.USER_LOOKUP,
			AdminACLs.USER_UPDATE_TRAITS,
			AdminACLs.INSTANCE_LIMIT_CONFIG_VIEW,
			AdminACLs.INSTANCE_LIMIT_CONFIG_UPDATE,
		]);
	}

	/** Runs `body` with `limits` in every rule and in one rule matching everyone, then restores the limits. */
	async function withLimits(limits: Record<string, number>, body: () => Promise<void>): Promise<void> {
		if (Object.keys(limits).length === 0) {
			await body();
			return;
		}
		const admin = await limitAdmin();
		const current = await createBuilder<{limit_config: LimitConfigSnapshot}>(harness, admin.token)
			.get('/admin/limit-config')
			.execute();
		const write = async (rules: LimitConfigSnapshot['rules']) => {
			await createBuilder(harness, admin.token)
				.put('/admin/limit-config')
				.body({limit_config: {traitDefinitions: current.limit_config.traitDefinitions, rules}})
				.expect(200)
				.execute();
		};
		const changed = current.limit_config.rules.map((rule) => ({...rule, limits: {...rule.limits, ...limits}}));
		await write([...changed, {id: 'gateway_port_contract', limits}]);
		try {
			await body();
		} finally {
			await write(current.limit_config.rules);
		}
	}

	/** The feature keys of a session answer, as the gateway reads them. */
	function featureKeys(data: SessionData): FeatureCase['answer'] {
		const keys: FeatureCase['answer'] = {};
		if (data.enabled_gateway_features !== undefined) keys.enabled_gateway_features = data.enabled_gateway_features;
		if (data.disabled_gateway_features !== undefined) keys.disabled_gateway_features = data.disabled_gateway_features;
		return keys;
	}

	it('fixture_has_a_default_and_a_feature_at_zero', () => {
		expect(FEATURE_CASES.map((entry) => entry.name)).toEqual(['default', 'game_icons_at_zero']);
		expect(FEATURE_CASES[0]!.limits).toEqual({});
		expect(Object.values(FEATURE_CASES[1]!.limits)).toEqual([0]);
	});

	it.each(FEATURE_CASES.map((entry) => [entry.name, entry] as const))(
		'gateway_and_api_agree_on_the_session_feature_keys (%s)',
		async (_name, entry) => {
			await withLimits(entry.limits, async () => {
				const data = await sessionAnswer();
				expect(featureKeys(data)).toEqual(entry.answer);
				// The gateway computes READY's list; the API never sends one.
				expect(data).not.toHaveProperty('gateway_features');
			});
		},
	);

	it('session_request_with_unread_counts_capable_is_accepted', async () => {
		expect(UNREAD_REQUEST).toEqual({type: 'session', unread_counts_capable: true});
		const owner = await createTestAccount(harness);
		const member = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'gateway port contract');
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

		// The request a gateway sends for the identify bit: the API reads it and answers with counts.
		const capable = await sessionAnswer(UNREAD_REQUEST, member);
		expect(capable.read_states?.find((row) => row.id === channel.id)?.unread_count).toBe(2);
		// Without the key, the same session gets none.
		const plain = await sessionAnswer({}, member);
		expect(plain.read_states?.find((row) => row.id === channel.id)).not.toHaveProperty('unread_count');
	});
});
