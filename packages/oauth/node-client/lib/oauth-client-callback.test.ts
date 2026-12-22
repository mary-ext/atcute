import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	ACCOUNT,
	FakeOAuthServer,
	ISSUER,
	OTHER_DID,
	TEST_DID,
	type TestClientOptions,
	createTestClient,
	createTokenResponse,
} from './_test-util/harness.ts';
import { OAuthCallbackError } from './errors.ts';

afterEach(() => {
	vi.restoreAllMocks();
});

/** starts a flow and approves it, leaving only the callback */
const startFlow = async (options?: TestClientOptions) => {
	const client = await createTestClient(options);
	const { stateId } = await client.oauth.authorize({ target: ACCOUNT });

	return { ...client, stateId, params: client.server.approve(stateId) };
};

it('exchanges the code and hands back the user state', async () => {
	const { login, sessions, states, server } = await createTestClient();

	const { session, state } = await login({ state: { from: '/home' } });

	expect(session.did).toBe(TEST_DID);
	expect(state).toEqual({ from: '/home' });
	expect(sessions.get(TEST_DID)?.tokenSet).toMatchObject({ iss: ISSUER, access_token: 'access-1' });
	expect(states.get(server.parRequests[0]!.get('state')!)).toBeUndefined();
});

describe('rejected before touching the stored state', () => {
	it.each([
		['a JARM response', { response: 'eyJ...' }, 'JARM response mode is not supported'],
		['a missing state', { code: 'code-1', iss: ISSUER }, 'missing state parameter'],
		['an unknown state', { code: 'code-1', iss: ISSUER, state: 'unknown' }, 'unknown state'],
	])('%s', async (_name, params, message) => {
		const { oauth, server } = await createTestClient();

		await expect(oauth.callback(new URLSearchParams(params))).rejects.toThrow(message);
		expect(server.requests).toEqual([]);
	});

	it('a state that does not belong to this user agent', async () => {
		const { oauth, states, stateId, params } = await startFlow();

		await expect(oauth.callback(params, { expectedState: 'wrong-state' })).rejects.toThrow('state mismatch');
		expect(states.get(stateId)).toBeDefined();

		await expect(oauth.callback(params, { expectedState: stateId })).resolves.toBeDefined();
	});
});

describe('rejected after consuming the stored state', () => {
	it.each<[name: string, edit: (params: URLSearchParams) => void, expected: Partial<OAuthCallbackError>]>([
		['a missing code', (params) => params.delete('code'), { message: 'missing code parameter' }],
		// both guard against mix-up attacks, RFC 9207
		[
			'an issuer other than the one asked',
			(params) => params.set('iss', 'https://evil.example.com'),
			{ message: 'issuer mismatch' },
		],
		[
			'a missing issuer when the server supports sending it',
			(params) => params.delete('iss'),
			{ message: 'missing iss parameter' },
		],
		[
			'an error response',
			(params) => {
				params.delete('code');
				params.set('error', 'access_denied');
				params.set('error_description', 'user said no');
			},
			{ error: 'access_denied', message: 'user said no' },
		],
	])('%s', async (_name, edit, expected) => {
		const { oauth, server, sessions, states, stateId, params } = await startFlow();
		edit(params);

		const err = await oauth.callback(params).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(OAuthCallbackError);
		expect(err).toMatchObject({ state: stateId, ...expected });
		expect(states.get(stateId)).toBeUndefined();
		expect(sessions.get(TEST_DID)).toBeUndefined();
		// the code must never reach a server that wasn't confirmed to be the one that issued it
		expect(server.tokenRequests).toEqual([]);
	});

	it('an expired state', async () => {
		const { oauth, server, states, stateId, params } = await startFlow();
		states.set(stateId, { ...states.get(stateId)!, expiresAt: Date.now() - 1 });

		await expect(oauth.callback(params)).rejects.toThrow('state expired');
		expect(states.get(stateId)).toBeUndefined();
		expect(server.tokenRequests).toEqual([]);
	});

	it('a replayed callback', async () => {
		const { oauth, server, params } = await startFlow();
		await oauth.callback(params);

		await expect(oauth.callback(params)).rejects.toThrow('unknown state');
		expect(server.tokenRequests).toHaveLength(1);
	});
});

it('accepts a missing issuer when the server does not support sending it', async () => {
	const server = new FakeOAuthServer();
	server.asMetadata.authorization_response_iss_parameter_supported = false;
	const { oauth, params } = await startFlow({ server });
	params.delete('iss');

	await expect(oauth.callback(params)).resolves.toBeDefined();
});

it('revokes the grant when another account signed in than the one requested', async () => {
	const { oauth, server, sessions, params } = await startFlow();
	server.identity = { ...server.identity, did: OTHER_DID };

	await expect(oauth.callback(params)).rejects.toThrow('sub mismatch');
	expect(server.revoked).toEqual(['refresh-1']);
	expect(sessions.get(OTHER_DID)).toBeUndefined();
});

it('revokes the grant when the account does not use this authorization server', async () => {
	const { oauth, server, params } = await startFlow();
	server.onToken = () => {
		// the server claims an account whose PDS trusts a different issuer
		server.prMetadata.authorization_servers = ['https://real-auth.example.com'];
		server.onForeign = () =>
			Response.json({
				...server.asMetadata,
				issuer: 'https://real-auth.example.com',
			});
		return Response.json(createTokenResponse());
	};

	await expect(oauth.callback(params)).rejects.toThrow('issuer mismatch');
	expect(server.revoked).toEqual(['refresh-1']);
});

describe('session ID', () => {
	it('is derived from the verified account and the user state', async () => {
		const createSessionId = vi.fn<NonNullable<TestClientOptions['createSessionId']>>(async () => 'custom-id');
		const { login, sessions } = await createTestClient({ createSessionId });

		const { session } = await login({ state: { deviceId: 'browser-a' } });

		expect(createSessionId).toHaveBeenCalledWith({ sub: TEST_DID, state: { deviceId: 'browser-a' } });
		expect(session.sessionId).toBe('custom-id');
		expect(sessions.get('custom-id')).toBeDefined();
	});

	it.each([
		['is empty', () => '', 'sessionId must not be empty'],
		[
			'cannot be generated',
			() => {
				throw new Error('generator failed');
			},
			'generator failed',
		],
	])('revokes the new grant when it %s', async (_name, createSessionId, message) => {
		const { login, server, sessions } = await createTestClient({ createSessionId });
		const setSession = vi.spyOn(sessions, 'set');

		await expect(login()).rejects.toThrow(message);
		expect(server.revoked).toEqual(['refresh-1']);
		expect(setSession).not.toHaveBeenCalled();
	});

	it('revokes the grant it supersedes, without failing the login if that fails', async () => {
		const { login, server, sessions } = await createTestClient({ createSessionId: () => 'shared' });

		await login();
		await login();
		expect(sessions.get('shared')?.tokenSet.refresh_token).toBe('refresh-2');
		expect(server.revoked).toEqual(['refresh-1']);

		server.onRevoke = () => Response.json({ error: 'server_error' }, { status: 500 });
		await login();
		expect(sessions.get('shared')?.tokenSet.refresh_token).toBe('refresh-3');
		expect(server.revoked).toEqual(['refresh-1', 'refresh-2']);
	});
});
