import { describe, expect, it, vi } from 'vitest';

import { DohJsonHandleResolver } from './doh-json.ts';

const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';

/**
 * creates a DNS-over-HTTPS response to a TXT query.
 *
 * @param options DNS status code, and the contents of the TXT records
 * @returns response in the JSON format shared by Google and Cloudflare
 */
const dohResponse = ({ status = 0, txt = [] }: { status?: number; txt?: string[] }): Response => {
	const name = '_atproto.example.com.';

	return Response.json({
		Status: status,
		TC: false,
		RD: true,
		RA: true,
		AD: false,
		CD: false,
		Question: [{ name, type: 16 }],
		Answer: txt.length > 0 ? txt.map((data) => ({ name, type: 16, TTL: 300, data })) : undefined,
	});
};

const createResolver = (respond: () => Response) => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
	return { fetch, resolver: new DohJsonHandleResolver({ dohUrl: 'https://dns.example/dns-query', fetch }) };
};

describe('DohJsonHandleResolver', () => {
	it('queries the TXT records of the handle', async () => {
		const { fetch, resolver } = createResolver(() => dohResponse({ txt: [`did=${DID}`] }));
		const signal = new AbortController().signal;

		expect(await resolver.resolve('example.com', { signal, noCache: true })).toBe(DID);

		const [input, init] = fetch.mock.calls[0]!;
		expect(new Request(input).url).toBe('https://dns.example/dns-query?name=_atproto.example.com&type=TXT');
		expect(init).toMatchObject({ signal, cache: 'no-cache', headers: { accept: 'application/dns-json' } });
	});

	it('ignores unrelated records', async () => {
		const { resolver } = createResolver(() => dohResponse({ txt: ['v=spf1 -all', `did=${DID}`, 'x'] }));

		expect(await resolver.resolve('example.com')).toBe(DID);
	});

	it.each<[name: string, response: Parameters<typeof dohResponse>[0], error: object]>([
		['multiple DIDs', { txt: [`did=${DID}`, 'did=did:web:other.example'] }, { name: 'AmbiguousHandleError' }],
		['a nonexistent domain', { status: 3 }, { name: 'DidNotFoundError', handle: 'example.com' }],
		['no records', {}, { name: 'DidNotFoundError' }],
		['only unrelated records', { txt: ['v=spf1 -all'] }, { name: 'DidNotFoundError' }],
		[
			'a DID that atproto does not support',
			{ txt: ['did=did:example:123'] },
			{ name: 'InvalidResolvedHandleError', did: 'did:example:123' },
		],
		[
			'a DNS failure',
			{ status: 2, txt: [`did=${DID}`] },
			{ name: 'FailedHandleResolutionError', cause: { message: 'dns returned 2' } },
		],
	])('throws on %s', async (_name, response, error) => {
		const { resolver } = createResolver(() => dohResponse(response));

		await expect(resolver.resolve('example.com')).rejects.toMatchObject(error);
	});

	it('throws on network errors', async () => {
		const cause = new TypeError('network error');
		const { resolver } = createResolver(() => {
			throw cause;
		});

		await expect(resolver.resolve('example.com')).rejects.toMatchObject({
			name: 'FailedHandleResolutionError',
			cause,
		});
	});
});
