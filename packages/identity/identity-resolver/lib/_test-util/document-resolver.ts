import type { Did } from '@atcute/lexicons/syntax';

import { describe, expect, it, vi } from 'vitest';

import { DocumentNotFoundError, FailedDocumentResolutionError } from '../errors.ts';
import type { DidDocumentResolver } from '../types.ts';

export interface DocumentResolverSuite<TMethod extends string> {
	/** creates the resolver under test */
	create: (options: { fetch: typeof fetch }) => DidDocumentResolver<TMethod>;
	did: Did<TMethod>;
	/** URL the document should be requested from */
	url: string;
	/** expected value of the `accept` header */
	accept: string;
	/** content types to allow, besides `application/json` */
	mediaTypes: string[];
	/** converts a document to the response body of the service. defaults to the document itself */
	toBody?: (document: { id: string; alsoKnownAs?: string[] }) => unknown;
}

/**
 * registers the tests every resolver which fetches documents must pass.
 *
 * @param suite resolver to test, and how it's expected to make requests
 */
export const testDocumentResolver = <TMethod extends string>({
	create,
	did,
	url,
	accept,
	mediaTypes,
	toBody = (document) => document,
}: DocumentResolverSuite<TMethod>): void => {
	const DOCUMENT = { id: did };

	const createWith = (respond: () => Response) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
		return { fetch, resolver: create({ fetch }) };
	};

	it('requests and validates the document', async () => {
		const { fetch, resolver } = createWith(() => Response.json(toBody(DOCUMENT)));
		const signal = new AbortController().signal;

		expect(await resolver.resolve(did, { signal, noCache: true })).toEqual(DOCUMENT);

		expect(fetch).toHaveBeenCalledTimes(1);
		const [input, init] = fetch.mock.calls[0]!;
		expect(new Request(input).url).toBe(url);
		expect(new Headers(init!.headers).get('accept')).toBe(accept);
		expect(init).toMatchObject({ signal, cache: 'no-cache' });
	});

	describe('content types', () => {
		it.each([
			'application/json',
			// media types are case-insensitive and may carry parameters
			'Application/JSON; charset=utf-8',
			...mediaTypes,
		])('accepts %s', async (contentType) => {
			const { resolver } = createWith(() => {
				return Response.json(toBody(DOCUMENT), { headers: { 'content-type': contentType } });
			});

			expect(await resolver.resolve(did)).toEqual(DOCUMENT);
		});

		it.each(['application/problem+json', 'text/html'])('rejects %s', async (contentType) => {
			const { resolver } = createWith(() => {
				return Response.json(toBody(DOCUMENT), { headers: { 'content-type': contentType } });
			});

			await expect(resolver.resolve(did)).rejects.toThrow(FailedDocumentResolutionError);
		});
	});

	it('reports missing documents', async () => {
		const { resolver } = createWith(() => new Response(null, { status: 404 }));

		await expect(resolver.resolve(did)).rejects.toThrow(DocumentNotFoundError);
	});

	it.each<[name: string, respond: () => Response, cause?: string]>([
		['a server error', () => new Response(null, { status: 500 })],
		['an invalid document', () => Response.json(toBody({ id: 'example.com' }))],
		[
			'a document for another DID',
			() => Response.json(toBody({ id: 'did:web:other.example' })),
			'did document id mismatch; got=did:web:other.example',
		],
		[
			'an oversized document',
			() => Response.json(toBody({ id: did, alsoKnownAs: [`at://${'a'.repeat(21 * 1024)}`] })),
		],
		[
			'a network error',
			() => {
				throw new TypeError('network error');
			},
			'network error',
		],
	])('fails on %s', async (_name, respond, cause) => {
		const { resolver } = createWith(respond);
		const error = await resolver.resolve(did).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(FailedDocumentResolutionError);
		expect(error).toMatchObject({ did, cause: cause !== undefined ? { message: cause } : expect.any(Error) });
	});
};

/**
 * registers the test for resolvers which must not follow redirects.
 *
 * @param suite resolver to test
 */
export const testRedirectRejection = <TMethod extends string>({
	create,
	did,
}: Pick<DocumentResolverSuite<TMethod>, 'create' | 'did'>): void => {
	it('refuses to follow redirects', async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => {
			return new Response(null, { status: 302, headers: { location: 'https://other.example' } });
		});

		await expect(create({ fetch }).resolve(did)).rejects.toMatchObject({
			name: 'FailedDocumentResolutionError',
			cause: { message: 'unexpected redirect' },
		});
		expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
	});
};
