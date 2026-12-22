import { describe, expect, it, vi } from 'vitest';

import {
	type DocumentResolverSuite,
	testDocumentResolver,
	testRedirectRejection,
} from '../../_test-util/document-resolver.ts';
import { ImproperDidError, UnsupportedDidMethodError } from '../../errors.ts';

import { AtprotoWebDidDocumentResolver, WebDidDocumentResolver } from './web.ts';

describe.each([
	['WebDidDocumentResolver', WebDidDocumentResolver],
	['AtprotoWebDidDocumentResolver', AtprotoWebDidDocumentResolver],
])('%s', (_name, Resolver) => {
	const suite: DocumentResolverSuite<'web'> = {
		create: (options) => new Resolver(options),
		did: 'did:web:zio.sh',
		url: 'https://zio.sh/.well-known/did.json',
		accept: 'application/did+ld+json,application/did+json,application/json',
		mediaTypes: ['application/did+json', 'application/did+ld+json'],
	};

	testDocumentResolver(suite);
	testRedirectRejection(suite);

	it('resolves localhost over http', async () => {
		const did = 'did:web:localhost%3A3000';
		const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ id: did }));

		expect(await new Resolver({ fetch }).resolve(did)).toEqual({ id: did });
		expect(new Request(fetch.mock.calls[0]![0]).url).toBe('http://localhost:3000/.well-known/did.json');
	});

	it('rejects other methods', async () => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately mismatched
		const did = 'did:plc:ia76kvnndjutgedggx2ibrem' as 'did:web:zio.sh';

		await expect(new Resolver().resolve(did)).rejects.toThrow(UnsupportedDidMethodError);
	});
});

describe('WebDidDocumentResolver', () => {
	it('resolves DIDs with a path', async () => {
		const did = 'did:web:zio.sh:users:mary';
		const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ id: did }));

		expect(await new WebDidDocumentResolver({ fetch }).resolve(did)).toEqual({ id: did });
		expect(new Request(fetch.mock.calls[0]![0]).url).toBe('https://zio.sh/users/mary/did.json');
	});
});

describe('AtprotoWebDidDocumentResolver', () => {
	it.each([
		'did:web:zio.sh:foo',
		'did:web:zio.sh%2Ffoo%3F',
		'did:web:user%40zio.sh',
		'did:web:zio.sh%3A8443',
		'did:web:127.0.0.1',
	] as const)('rejects %s as unsupported by atproto', async (did) => {
		const fetch = vi.fn<typeof globalThis.fetch>();

		await expect(new AtprotoWebDidDocumentResolver({ fetch }).resolve(did)).rejects.toThrow(ImproperDidError);
		expect(fetch).not.toHaveBeenCalled();
	});
});
