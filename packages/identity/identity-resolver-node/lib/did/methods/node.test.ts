import dns from 'node:dns/promises';

import { describe, expect, it, vi } from 'vitest';

import { NodeDnsHandleResolver } from './node.ts';

const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';

const mockTxtRecords = (records: string[][]) => vi.spyOn(dns, 'resolveTxt').mockResolvedValue(records);

describe('NodeDnsHandleResolver', () => {
	const resolver = new NodeDnsHandleResolver();

	it('queries the TXT records of the handle', async () => {
		using resolveTxt = mockTxtRecords([[`did=${DID}`]]);

		expect(await resolver.resolve('example.com')).toBe(DID);
		expect(resolveTxt).toHaveBeenCalledExactlyOnceWith('_atproto.example.com');
	});

	it('joins chunked records and ignores unrelated ones', async () => {
		using _resolveTxt = mockTxtRecords([['v=spf1 -all'], ['did=did:plc:ia76kvn', 'ndjutgedggx2ibrem'], []]);

		expect(await resolver.resolve('example.com')).toBe(DID);
	});

	it.each<[name: string, records: string[][], error: object]>([
		['multiple DIDs', [[`did=${DID}`], ['did=did:web:other.example']], { name: 'AmbiguousHandleError' }],
		['only unrelated records', [['v=spf1 -all']], { name: 'DidNotFoundError', handle: 'example.com' }],
		[
			'a DID that atproto does not support',
			[['did=did:example:123']],
			{ name: 'InvalidResolvedHandleError', did: 'did:example:123' },
		],
	])('throws on %s', async (_name, records, error) => {
		using _resolveTxt = mockTxtRecords(records);

		await expect(resolver.resolve('example.com')).rejects.toMatchObject(error);
	});

	it.each([
		['ENOTFOUND', 'DidNotFoundError'],
		// the name exists, but has no TXT records
		['ENODATA', 'DidNotFoundError'],
		['ESERVFAIL', 'FailedHandleResolutionError'],
	])('converts %s to %s', async (code, name) => {
		using _resolveTxt = vi
			.spyOn(dns, 'resolveTxt')
			.mockRejectedValue(Object.assign(new Error(`queryTxt ${code}`), { code }));

		await expect(resolver.resolve('example.com')).rejects.toMatchObject({ name });
	});

	it('throws if aborted during the lookup', async () => {
		const controller = new AbortController();
		const reason = new Error('cancelled');

		using _resolveTxt = vi.spyOn(dns, 'resolveTxt').mockImplementation(async () => {
			controller.abort(reason);
			return [[`did=${DID}`]];
		});

		await expect(resolver.resolve('example.com', { signal: controller.signal })).rejects.toMatchObject({
			name: 'FailedHandleResolutionError',
			cause: reason,
		});
	});

	it('queries the given nameservers', async () => {
		using systemResolveTxt = mockTxtRecords([]);
		using resolveTxt = vi.spyOn(dns.Resolver.prototype, 'resolveTxt').mockResolvedValue([[`did=${DID}`]]);

		const custom = new NodeDnsHandleResolver({ nameservers: ['192.0.2.1'] });

		expect(custom.nameservers).toEqual(['192.0.2.1']);
		expect(await custom.resolve('example.com')).toBe(DID);
		expect(resolveTxt).toHaveBeenCalledExactlyOnceWith('_atproto.example.com');
		expect(systemResolveTxt).not.toHaveBeenCalled();

		expect(resolver.nameservers).toBeUndefined();
	});
});
