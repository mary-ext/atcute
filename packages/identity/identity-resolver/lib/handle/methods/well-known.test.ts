import { describe, expect, it, vi } from 'vitest';

import { WellKnownHandleResolver } from './well-known.ts';

const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';

const createResolver = (respond: () => Response) => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
	return { fetch, resolver: new WellKnownHandleResolver({ fetch }) };
};

describe('WellKnownHandleResolver', () => {
	it('requests the well-known document', async () => {
		const { fetch, resolver } = createResolver(() => new Response(DID));
		const signal = new AbortController().signal;

		expect(await resolver.resolve('example.com', { signal, noCache: true })).toBe(DID);

		const [input, init] = fetch.mock.calls[0]!;
		expect(new Request(input).url).toBe('https://example.com/.well-known/atproto-did');
		expect(init).toMatchObject({ signal, cache: 'no-cache', redirect: 'manual' });
	});

	it.each([
		['surrounding whitespace', `   ${DID}  \n\n`],
		['anything after the first line', `${DID}\nhello`],
	])('ignores %s', async (_name, body) => {
		const { resolver } = createResolver(() => new Response(body));

		expect(await resolver.resolve('example.com')).toBe(DID);
	});

	it.each<[name: string, respond: () => Response, error: object]>([
		[
			'a 404 response',
			() => new Response(null, { status: 404 }),
			{ name: 'DidNotFoundError', handle: 'example.com' },
		],
		['a server error', () => new Response(null, { status: 500 }), { name: 'FailedHandleResolutionError' }],
		[
			'a redirect',
			() => new Response(null, { status: 302, headers: { location: 'https://other.example' } }),
			{ name: 'FailedHandleResolutionError', cause: { message: 'unexpected redirect' } },
		],
		[
			'an oversized response',
			() => new Response(`${DID}\n${'a'.repeat(4096)}`),
			{ name: 'FailedHandleResolutionError' },
		],
		[
			'a DID that atproto does not support',
			() => new Response('did:example:123'),
			{ name: 'InvalidResolvedHandleError', did: 'did:example:123' },
		],
		['something other than a DID', () => new Response('hello'), { name: 'InvalidResolvedHandleError' }],
		[
			'a network error',
			() => {
				throw new TypeError('network error');
			},
			{ name: 'FailedHandleResolutionError', cause: { message: 'network error' } },
		],
	])('throws on %s', async (_name, respond, error) => {
		const { resolver } = createResolver(respond);

		await expect(resolver.resolve('example.com')).rejects.toMatchObject(error);
	});
});
