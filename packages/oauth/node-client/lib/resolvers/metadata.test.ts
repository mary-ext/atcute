import { describe, expect, it, vi } from 'vitest';

import { ISSUER, PDS_URL, createAsMetadata, createPrMetadata } from '../_test-util/harness.ts';
import { MemoryStore } from '../utils/memory-store.ts';

import { AuthorizationServerMetadataResolver } from './authorization-server-metadata.ts';
import { ProtectedResourceMetadataResolver } from './protected-resource-metadata.ts';

const HTTP_URL = 'http://localhost:3000';

const createFetch = (body: unknown, init?: ResponseInit) => {
	return vi.fn<typeof fetch>(async () => Response.json(body, init));
};

const createAsResolver = (fetch: typeof globalThis.fetch, allowHttp?: boolean) => {
	return new AuthorizationServerMetadataResolver({ cache: new MemoryStore(), fetch, allowHttp });
};

const createPrResolver = (fetch: typeof globalThis.fetch, allowHttp?: boolean) => {
	return new ProtectedResourceMetadataResolver({ cache: new MemoryStore(), fetch, allowHttp });
};

describe.each([
	{
		name: 'AuthorizationServerMetadataResolver',
		create: createAsResolver,
		url: ISSUER,
		path: '/.well-known/oauth-authorization-server',
		metadata: createAsMetadata(),
		httpMetadata: createAsMetadata({ issuer: HTTP_URL }),
		otherMetadata: createAsMetadata({ issuer: 'https://other.example.com' }),
		mismatch: 'issuer mismatch',
	},
	{
		name: 'ProtectedResourceMetadataResolver',
		create: createPrResolver,
		url: PDS_URL,
		path: '/.well-known/oauth-protected-resource',
		metadata: createPrMetadata(),
		httpMetadata: createPrMetadata({ resource: HTTP_URL }),
		otherMetadata: createPrMetadata({ resource: 'https://other.example.com' }),
		mismatch: 'resource mismatch',
	},
])('$name', ({ create, url, path, metadata, httpMetadata, otherMetadata, mismatch }) => {
	it('fetches metadata once, then serves it from cache', async () => {
		const fetch = createFetch(metadata);
		const resolver = create(fetch);

		expect(await resolver.resolve(url)).toMatchObject(metadata);
		expect(await resolver.resolve(url)).toMatchObject(metadata);

		expect(fetch).toHaveBeenCalledOnce();
		const request = new Request(...fetch.mock.calls[0]!);
		expect(request.url).toBe(`${url}${path}`);
		// a redirect would let another host answer
		expect(request.redirect).toBe('manual');
	});

	it('only allows loopback http when told to', async () => {
		const fetch = createFetch(httpMetadata);

		await expect(create(fetch).resolve(HTTP_URL)).rejects.toThrow(/http \w+ not allowed/);
		expect(fetch).not.toHaveBeenCalled();

		const resolver = create(fetch, true);
		expect(await resolver.resolve(HTTP_URL)).toMatchObject(httpMetadata);
	});

	it.each([
		['a failed response', createFetch({ error: 'not found' }, { status: 404 }), 'unexpected status 404'],
		['metadata describing another server', createFetch(otherMetadata), mismatch],
	])('rejects %s', async (_name, fetch, message) => {
		const resolver = create(fetch);

		await expect(resolver.resolve(url)).rejects.toThrow(message);
	});
});

describe('AuthorizationServerMetadataResolver', () => {
	it.each([
		'authorization_endpoint',
		'token_endpoint',
		'pushed_authorization_request_endpoint',
		'revocation_endpoint',
	])('rejects a loopback http %s of an https issuer', async (name) => {
		const fetch = createFetch({ ...createAsMetadata(), [name]: 'http://127.0.0.1:3000/endpoint' });
		const resolver = createAsResolver(fetch);

		await expect(resolver.resolve(ISSUER)).rejects.toThrow('http endpoint not allowed');
	});

	it.each([`${ISSUER}/`, `${ISSUER}?a=1`])('rejects the issuer %s', async (issuer) => {
		const fetch = createFetch(createAsMetadata());
		const resolver = createAsResolver(fetch);

		await expect(resolver.resolve(issuer)).rejects.toMatchObject({ name: 'ValiError' });
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe('ProtectedResourceMetadataResolver', () => {
	it('looks at the origin of the URL only', async () => {
		const fetch = createFetch(createPrMetadata());
		const resolver = createPrResolver(fetch);

		expect(await resolver.resolve(`${PDS_URL}/xrpc/something`)).toMatchObject({ resource: PDS_URL });
	});

	it('rejects other protocols', async () => {
		const resolver = createPrResolver(createFetch({}));

		await expect(resolver.resolve('ftp://pds.example.com')).rejects.toThrow('invalid resource protocol');
	});
});
