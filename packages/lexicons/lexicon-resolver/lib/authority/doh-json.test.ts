import { describe, expect, it, vi } from 'vitest';

import { DohJsonLexiconAuthorityResolver } from './doh-json.ts';

const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';
const NSID = 'com.example.feed.post';

/** creates a response to a TXT query, in the JSON format shared by Google and Cloudflare */
const dohResponse = ({ status = 0, txt = [] }: { status?: number; txt?: string[] }): Response => {
	const name = '_lexicon.example.com.';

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
	const resolver = new DohJsonLexiconAuthorityResolver({ dohUrl: 'https://dns.example/dns-query', fetch });

	return { fetch, resolver };
};

describe('DohJsonLexiconAuthorityResolver', () => {
	it('queries the TXT records of the authority', async () => {
		const { fetch, resolver } = createResolver(() => dohResponse({ txt: [`did=${DID}`] }));
		const signal = new AbortController().signal;

		expect(await resolver.resolve(NSID, { signal, noCache: true })).toBe(DID);

		const [input, init] = fetch.mock.calls[0]!;
		expect(new Request(input).url).toBe(
			'https://dns.example/dns-query?name=_lexicon.feed.example.com&type=TXT',
		);
		expect(init).toMatchObject({ signal, cache: 'no-cache', headers: { accept: 'application/dns-json' } });
	});

	it('ignores unrelated records', async () => {
		const { resolver } = createResolver(() => dohResponse({ txt: ['v=spf1 -all', `did=${DID}`, 'x'] }));

		expect(await resolver.resolve(NSID)).toBe(DID);
	});

	it.each<[name: string, response: Parameters<typeof dohResponse>[0], error: object]>([
		[
			'multiple DIDs',
			{ txt: [`did=${DID}`, 'did=did:web:other.example'] },
			{ name: 'AmbiguousAuthorityError' },
		],
		['a nonexistent domain', { status: 3 }, { name: 'AuthorityNotFoundError', nsid: NSID }],
		['no records', {}, { name: 'AuthorityNotFoundError' }],
		['only unrelated records', { txt: ['v=spf1 -all'] }, { name: 'AuthorityNotFoundError' }],
		[
			'a DID that atproto does not support',
			{ txt: ['did=did:example:123'] },
			{ name: 'InvalidResolvedAuthorityError', did: 'did:example:123' },
		],
		[
			'a DNS failure',
			{ status: 2, txt: [`did=${DID}`] },
			{ name: 'FailedAuthorityResolutionError', cause: { message: 'dns returned 2' } },
		],
	])('throws on %s', async (_name, response, error) => {
		const { resolver } = createResolver(() => dohResponse(response));

		await expect(resolver.resolve(NSID)).rejects.toMatchObject(error);
	});

	it('throws on network errors', async () => {
		const cause = new TypeError('network error');
		const { resolver } = createResolver(() => {
			throw cause;
		});

		await expect(resolver.resolve(NSID)).rejects.toMatchObject({
			name: 'FailedAuthorityResolutionError',
			cause,
		});
	});
});
