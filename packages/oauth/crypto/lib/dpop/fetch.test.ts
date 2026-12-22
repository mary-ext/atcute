import { describe, expect, it } from 'vitest';

import { decodeJwt } from '../_test-util/jwt.ts';
import { sha256Base64Url } from '../hash/index.ts';

import { type CreateDpopFetchOptions, createDpopFetch } from './fetch.ts';
import { generateDpopKey } from './generate-key.ts';
import { verifyDpopProof } from './verify.ts';

const RESOURCE_URL = 'https://example.com/api';
const TOKEN_URL = 'https://auth.example.com/token';

const resourceChallenge = (nonce: string): Response => {
	return new Response(null, {
		status: 401,
		headers: { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"', 'DPoP-Nonce': nonce },
	});
};

const authChallenge = (nonce: string): Response => {
	return Response.json({ error: 'use_dpop_nonce' }, { status: 400, headers: { 'DPoP-Nonce': nonce } });
};

const createErrorResponse = (pull: UnderlyingDefaultSource<Uint8Array>['pull']): Response => {
	return new Response(new ReadableStream({ pull }), { status: 400, headers: { 'DPoP-Nonce': 'nonce-1' } });
};

const streamInit = (): RequestInit => ({
	method: 'POST',
	body: new Blob(['hello']).stream(),
	// @ts-expect-error -- Node fetch requires duplex for ReadableStream bodies
	duplex: 'half',
});

const failCache = (): Promise<never> => Promise.reject(new Error('cache down'));

/** creates a DPoP fetch that is given `responses` in order, decoding the proofs it sends */
const setup = async (responses: Response[], options?: Partial<CreateDpopFetchOptions>) => {
	const nonces = new Map<string, string>();
	const requests: Request[] = [];
	const pending = [...responses];

	const dpopFetch = createDpopFetch({
		key: await generateDpopKey(),
		nonces: { get: (key) => nonces.get(key), set: (key, value) => void nonces.set(key, value) },
		fetch: async (input) => {
			const response = pending.shift();
			if (!(input instanceof Request) || response === undefined) {
				throw new Error(`unexpected fetch`);
			}

			requests.push(input.clone());
			return response;
		},
		...options,
	});

	const proofs = () => requests.map((request) => decodeJwt(request.headers.get('DPoP')!).payload);

	return { dpopFetch, nonces, requests, proofs };
};

describe('proof', () => {
	it('is valid for the method and URL, leaving out the query and fragment', async () => {
		const { dpopFetch, requests } = await setup([new Response(), new Response(), new Response()]);

		await dpopFetch(RESOURCE_URL);
		await dpopFetch(`${RESOURCE_URL}?foo=bar#section`, { method: 'POST' });
		await dpopFetch(`${RESOURCE_URL}#section?foo=bar`, { method: 'PUT' });

		for (const [index, method] of ['GET', 'POST', 'PUT'].entries()) {
			const proof = requests[index]!.headers.get('DPoP');
			await expect(verifyDpopProof(proof, { method, url: RESOURCE_URL })).resolves.toBeDefined();
		}
		// only the proof leaves them out
		expect(requests[1]!.url).toBe(`${RESOURCE_URL}?foo=bar#section`);
	});

	it('is bound to the access token only for the DPoP scheme', async () => {
		const { dpopFetch, proofs, requests } = await setup([new Response(), new Response()]);

		await dpopFetch(RESOURCE_URL, { headers: { Authorization: 'DPoP my-token' } });
		await dpopFetch(RESOURCE_URL, { headers: { Authorization: 'Bearer my-token' } });

		expect(requests[0]!.headers.get('Authorization')).toBe('DPoP my-token');
		expect(proofs().map(({ ath }) => ath)).toEqual([await sha256Base64Url('my-token'), undefined]);
	});
});

describe('nonce', () => {
	it('is remembered per origin and used from then on', async () => {
		const { dpopFetch, proofs } = await setup([
			new Response(null, { headers: { 'DPoP-Nonce': 'nonce-1' } }),
			new Response(),
			new Response(),
		]);

		await dpopFetch(RESOURCE_URL);
		await dpopFetch('https://example.com/other');
		await dpopFetch('https://another.example.com/api');

		expect(proofs().map(({ nonce }) => nonce)).toEqual([undefined, 'nonce-1', undefined]);
	});

	it.each([
		['a resource server', RESOURCE_URL, false, resourceChallenge],
		['an authorization server', TOKEN_URL, true, authChallenge],
		['a server of unknown kind, as a resource', RESOURCE_URL, undefined, resourceChallenge],
		['a server of unknown kind, as an authorization server', TOKEN_URL, undefined, authChallenge],
	])('is adopted by retrying once for %s', async (_name, url, isAuthServer, challenge) => {
		const { dpopFetch, nonces, proofs, requests } = await setup(
			[challenge('nonce-1'), new Response('ok', { headers: { 'DPoP-Nonce': 'nonce-2' } })],
			{ isAuthServer },
		);

		const response = await dpopFetch(url, {
			method: 'POST',
			headers: { Authorization: 'DPoP my-token' },
			body: 'hello',
		});

		expect(await response.text()).toBe('ok');
		expect(await Promise.all(requests.map((request) => request.text()))).toEqual(['hello', 'hello']);
		expect(nonces.get(new URL(url).origin)).toBe('nonce-2');

		const [first, second] = proofs();
		expect([first.nonce, second.nonce]).toEqual([undefined, 'nonce-1']);
		expect(second.ath).toBe(first.ath);
		expect(second.jti).not.toBe(first.jti);
	});

	it.each<[name: string, isAuthServer: boolean, response: Response]>([
		['the kind of challenge is for resource servers', true, resourceChallenge('nonce-1')],
		['the kind of challenge is for authorization servers', false, authChallenge('nonce-1')],
		['no nonce came with the challenge', true, Response.json({ error: 'use_dpop_nonce' }, { status: 400 })],
		[
			'the error is about something else',
			true,
			Response.json({ error: 'invalid_grant' }, { status: 400, headers: { 'DPoP-Nonce': 'nonce-1' } }),
		],
		[
			'the error is not JSON',
			true,
			new Response('Bad Request', { status: 400, headers: { 'DPoP-Nonce': 'nonce-1' } }),
		],
	])('does not cause a retry if %s', async (_name, isAuthServer, challenge) => {
		const { dpopFetch, requests } = await setup([challenge], { isAuthServer });

		// the body has to stay readable for the caller
		expect(await dpopFetch(TOKEN_URL, { method: 'POST' })).toBe(challenge);
		expect(challenge.bodyUsed).toBe(false);
		expect(requests).toHaveLength(1);
	});

	it.each<[name: string, args: () => Parameters<typeof fetch>]>([
		['a stream', () => [RESOURCE_URL, streamInit()]],
		['a Request', () => [new Request(RESOURCE_URL, { method: 'POST', body: 'hello' })]],
	])('does not cause a retry if the body was %s', async (_name, args) => {
		const { dpopFetch, nonces, requests } = await setup([resourceChallenge('nonce-1')]);

		expect((await dpopFetch(...args())).status).toBe(401);
		expect(requests).toHaveLength(1);
		expect(nonces.get('https://example.com')).toBe('nonce-1');
	});

	it('is optional when its cache is down', async () => {
		const { dpopFetch, requests } = await setup(
			[resourceChallenge('nonce-1'), new Response(null, { headers: { 'DPoP-Nonce': 'nonce-2' } })],
			{ nonces: { get: failCache, set: failCache } },
		);

		expect((await dpopFetch(RESOURCE_URL)).status).toBe(200);
		expect(requests).toHaveLength(2);
	});
});

describe('authorization server errors', () => {
	it('are not read past a limit', async () => {
		let pulls = 0;
		const { dpopFetch, requests } = await setup([
			createErrorResponse((controller) => {
				if (++pulls > 100) {
					controller.close();
					return;
				}
				controller.enqueue(new Uint8Array(1024).fill(0x20));
			}),
		]);

		expect((await dpopFetch(TOKEN_URL, { method: 'POST' })).status).toBe(400);
		expect(requests).toHaveLength(1);
		expect(pulls).toBeLessThan(20);
	});

	it('propagate failures to read them', async () => {
		const { dpopFetch } = await setup([
			createErrorResponse(() => {
				throw new Error('boom');
			}),
		]);

		await expect(dpopFetch(TOKEN_URL, { method: 'POST' })).rejects.toThrow('boom');
	});
});

it('refuses a key the server does not support', async () => {
	await expect(setup([], { supportedAlgs: ['RS256', 'RS512'] })).rejects.toThrow('not supported by server');
	await expect(setup([], { supportedAlgs: ['RS256', 'ES256'] })).resolves.toBeDefined();
});
