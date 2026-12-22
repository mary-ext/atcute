import { describe, expect, it, vi } from 'vitest';

import { XrpcHandleResolver } from './xrpc.ts';

const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';

const createResolver = (respond: () => Response) => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
	return { fetch, resolver: new XrpcHandleResolver({ serviceUrl: 'https://pds.example', fetch }) };
};

describe('XrpcHandleResolver', () => {
	it('asks the service to resolve the handle', async () => {
		const { fetch, resolver } = createResolver(() => Response.json({ did: DID }));
		const signal = new AbortController().signal;

		expect(await resolver.resolve('example.com', { signal, noCache: true })).toBe(DID);

		const [input, init] = fetch.mock.calls[0]!;
		expect(new Request(input).url).toBe(
			'https://pds.example/xrpc/com.atproto.identity.resolveHandle?handle=example.com',
		);
		expect(init).toMatchObject({ signal, cache: 'no-cache', headers: { accept: 'application/json' } });
	});

	it.each<[name: string, respond: () => Response, error: string]>([
		// the service responds with 400 if it can't resolve the handle
		['a 400 response', () => new Response(null, { status: 400 }), 'DidNotFoundError'],
		['a server error', () => new Response(null, { status: 500 }), 'FailedHandleResolutionError'],
		[
			'a DID that atproto does not support',
			() => Response.json({ did: 'did:example:123' }),
			'FailedHandleResolutionError',
		],
		['a response without a DID', () => Response.json({}), 'FailedHandleResolutionError'],
	])('throws on %s', async (_name, respond, name) => {
		const { resolver } = createResolver(respond);

		await expect(resolver.resolve('example.com')).rejects.toMatchObject({ name, handle: 'example.com' });
	});
});
