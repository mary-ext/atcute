import dns from 'node:dns/promises';

import { describe, expect, it, vi } from 'vitest';

import { NodeDnsLexiconAuthorityResolver } from './node-dns.ts';

const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';

const mockTxtRecords = (records: string[][]) => vi.spyOn(dns, 'resolveTxt').mockResolvedValue(records);

describe('NodeDnsLexiconAuthorityResolver', () => {
	const resolver = new NodeDnsLexiconAuthorityResolver();

	it('queries the TXT records of the authority', async () => {
		using resolveTxt = mockTxtRecords([[`did=${DID}`]]);

		expect(await resolver.resolve('com.example.feed.post')).toBe(DID);
		expect(resolveTxt).toHaveBeenCalledExactlyOnceWith('_lexicon.feed.example.com');
	});

	it('joins chunked records and ignores unrelated ones', async () => {
		using _resolveTxt = mockTxtRecords([['v=spf1 -all'], ['did=did:plc:ia76kvn', 'ndjutgedggx2ibrem'], []]);

		expect(await resolver.resolve('com.example.feed.post')).toBe(DID);
	});

	it.each<[name: string, records: string[][], error: object]>([
		['multiple DIDs', [[`did=${DID}`], ['did=did:web:other.example']], { name: 'AmbiguousAuthorityError' }],
		[
			'only unrelated records',
			[['v=spf1 -all']],
			{ name: 'AuthorityNotFoundError', nsid: 'com.example.feed.post' },
		],
		[
			'a DID that atproto does not support',
			[['did=did:example:123']],
			{ name: 'InvalidResolvedAuthorityError', did: 'did:example:123' },
		],
	])('throws on %s', async (_name, records, error) => {
		using _resolveTxt = mockTxtRecords(records);

		await expect(resolver.resolve('com.example.feed.post')).rejects.toMatchObject(error);
	});

	it.each([
		['ENOTFOUND', 'AuthorityNotFoundError'],
		// the name exists, but has no TXT records
		['ENODATA', 'AuthorityNotFoundError'],
		['ESERVFAIL', 'FailedAuthorityResolutionError'],
	])('converts %s to %s', async (code, name) => {
		using _resolveTxt = vi
			.spyOn(dns, 'resolveTxt')
			.mockRejectedValue(Object.assign(new Error(`queryTxt ${code}`), { code }));

		await expect(resolver.resolve('com.example.feed.post')).rejects.toMatchObject({ name });
	});

	it('throws if aborted during the lookup', async () => {
		const controller = new AbortController();
		const reason = new Error('cancelled');

		using _resolveTxt = vi.spyOn(dns, 'resolveTxt').mockImplementation(async () => {
			controller.abort(reason);
			return [[`did=${DID}`]];
		});

		await expect(
			resolver.resolve('com.example.feed.post', { signal: controller.signal }),
		).rejects.toMatchObject({
			name: 'FailedAuthorityResolutionError',
			cause: reason,
		});
	});

	it('queries the given nameservers', async () => {
		using systemResolveTxt = mockTxtRecords([]);
		using resolveTxt = vi.spyOn(dns.Resolver.prototype, 'resolveTxt').mockResolvedValue([[`did=${DID}`]]);

		const custom = new NodeDnsLexiconAuthorityResolver({ nameservers: ['192.0.2.1'] });

		expect(custom.nameservers).toEqual(['192.0.2.1']);
		expect(await custom.resolve('com.example.feed.post')).toBe(DID);
		expect(resolveTxt).toHaveBeenCalledExactlyOnceWith('_lexicon.feed.example.com');
		expect(systemResolveTxt).not.toHaveBeenCalled();

		expect(resolver.nameservers).toBeUndefined();
	});
});
