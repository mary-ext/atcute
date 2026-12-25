import type { Did } from '@atcute/lexicons/syntax';

import { describe, expect, it } from 'vitest';

import { TapError } from './errors.ts';
import { TapClient, type TapClientOptions } from './tap-client.ts';

const DID: Did = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';

const setup = (respond: () => Response, options?: Partial<TapClientOptions>) => {
	const requests: Request[] = [];
	const client = new TapClient({
		service: 'http://tap.test:2480',
		async fetch(input, init) {
			requests.push(new Request(input, init));
			return respond();
		},
		...options,
	});

	return { client, requests };
};

describe('repositories', () => {
	it.each([
		['addRepos', 'add'],
		['removeRepos', 'remove'],
	] as const)('%s() sends DIDs in groups that Tap can handle', async (method, path) => {
		const { client, requests } = setup(() => new Response());
		const dids = Array.from({ length: 1_001 }, (_, index): Did => `did:web:${index}.test`);

		await client[method](dids);

		expect(requests).toHaveLength(3);
		expect(requests[0]).toMatchObject({ method: 'POST', url: `http://tap.test:2480/repos/${path}` });
		expect(requests[0]!.headers.get('content-type')).toBe('application/json');

		const bodies = await Promise.all(requests.map((request) => request.json()));
		expect(bodies.flatMap((body) => body.dids)).toEqual(dids);
	});

	it('addRepos() does nothing without DIDs, and rejects invalid ones', async () => {
		const { client, requests } = setup(() => new Response());

		await client.addRepos([]);
		// @ts-expect-error -- an easy mistake to make
		await expect(client.addRepos([DID, 'alice.test'])).rejects.toThrow(TypeError);
		expect(requests).toEqual([]);
	});

	it('getRepoInfo() leaves out what is not known yet', async () => {
		const info = { did: DID, handle: '', state: 'pending', rev: '', records: 0, error: '', retries: 0 };
		const { client, requests } = setup(() => Response.json(info));

		await expect(client.getRepoInfo(DID)).resolves.toStrictEqual({
			did: DID,
			state: 'pending',
			records: 0,
			retries: 0,
		});
		expect(requests[0]!.url).toBe(`http://tap.test:2480/info/${DID}`);
	});

	it('getRepoInfo() returns everything else', async () => {
		const info = {
			did: DID,
			handle: 'alice.test',
			state: 'error',
			rev: '3k3m5z2zq2f2x',
			records: 12,
			error: 'failed to get repo',
			retries: 2,
		};
		const { client } = setup(() => Response.json(info));

		await expect(client.getRepoInfo(DID)).resolves.toStrictEqual(info);
	});

	it('resolveDid() returns the document', async () => {
		const document = { '@context': ['https://www.w3.org/ns/did/v1'], id: DID };
		const { client } = setup(() => Response.json(document));

		await expect(client.resolveDid(DID)).resolves.toEqual(document);
	});

	it.each(['getRepoInfo', 'resolveDid'] as const)('%s() returns null if not found', async (method) => {
		const { client } = setup(() => new Response(null, { status: 404 }));
		await expect(client[method](DID)).resolves.toBe(null);
	});

	it.each(['getRepoInfo', 'resolveDid'] as const)('%s() rejects invalid DIDs', async (method) => {
		const { client, requests } = setup(() => new Response());

		// @ts-expect-error -- would end up requesting something else
		await expect(client[method]('../health')).rejects.toThrow(TypeError);
		expect(requests).toEqual([]);
	});
});

describe('monitoring', () => {
	it.each([
		['checkHealth', 'health', { status: 'ok' }, undefined],
		['getRepoCount', 'stats/repo-count', { repo_count: 1 }, 1],
		['getRecordCount', 'stats/record-count', { record_count: 2 }, 2],
		['getOutboxSize', 'stats/outbox-buffer', { outbox_buffer: 3 }, 3],
		['getResyncBufferSize', 'stats/resync-buffer', { resync_buffer: 4 }, 4],
		['getCursors', 'stats/cursors', { firehose: 5, list_repos: 'a' }, { firehose: 5, listRepos: 'a' }],
		['getCursors', 'stats/cursors', { list_repos: '' }, {}],
	] as const)('%s() reads /%s', async (method, path, body, expected) => {
		const { client, requests } = setup(() => Response.json(body));

		await expect(client[method]()).resolves.toStrictEqual(expected);
		expect(requests[0]!.url).toBe(`http://tap.test:2480/${path}`);
	});
});

describe('requests', () => {
	it.each([
		['http://tap.test', 'http://tap.test/health'],
		['https://example.com/tap', 'https://example.com/tap/health'],
		['https://example.com/tap/', 'https://example.com/tap/health'],
	])('resolves paths against %s', async (service, expected) => {
		const { client, requests } = setup(() => Response.json({ status: 'ok' }), { service });

		await client.checkHealth();
		expect(requests[0]!.url).toBe(expected);
	});

	it('only authenticates with a password', async () => {
		const open = setup(() => Response.json({ status: 'ok' }));
		const closed = setup(() => Response.json({ status: 'ok' }), { adminPassword: 'hunter2' });

		await Promise.all([open.client.checkHealth(), closed.client.checkHealth()]);
		expect(open.requests[0]!.headers.has('authorization')).toBe(false);
		expect(closed.requests[0]!.headers.get('authorization')).toBe('Basic YWRtaW46aHVudGVyMg==');
	});

	it.each([
		['the message from Tap', Response.json({ message: 'repo is busy' }, { status: 503 }), 'repo is busy'],
		['the status', new Response('<html>', { status: 503, statusText: 'Unavailable' }), '503 Unavailable'],
	])('fails with %s', async (_name, response, message) => {
		const { client } = setup(() => response.clone());

		for (const request of [client.addRepos([DID]), client.getRepoInfo(DID)]) {
			await expect(request).rejects.toMatchObject({ name: 'TapError', status: 503, message });
		}
	});

	it.each([
		['invalid', Response.json({ repo_count: 'many' })],
		['not json', new Response('<html>')],
		['missing', new Response(null, { status: 404 })],
	])('fails if the response is %s', async (_name, response) => {
		await expect(setup(() => response).client.getRepoCount()).rejects.toThrow(TapError);
	});

	it('can be aborted', async () => {
		const reason = new Error(`stop`);
		const { client } = setup(() => Response.error(), { fetch });

		await expect(client.checkHealth({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
	});
});

it('rejects services that are not reachable over http', () => {
	expect(() => new TapClient({ service: 'ws://tap.test' })).toThrow(TypeError);
	expect(() => new TapClient({ service: 'tap.test' })).toThrow(TypeError);
});
