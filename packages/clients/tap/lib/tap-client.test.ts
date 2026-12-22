import type { Did } from '@atcute/lexicons';

import { ValiError } from 'valibot';
import { describe, expect, it } from 'vitest';

import { startServer } from './_test-util/ws-server.ts';
import { TapClient } from './tap-client.ts';

const DID: Did = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';

const REPO_INFO = {
	did: DID,
	handle: 'alice.test',
	state: 'active',
	rev: '3k3m5z2zq2f2x',
	records: 12,
};

const setup = (respond: () => Response, adminPassword?: string) => {
	const requests: Request[] = [];
	const client = new TapClient({
		url: 'http://tap.test:2480',
		adminPassword,
		async fetch(input, init) {
			requests.push(new Request(input, init));
			return respond();
		},
	});

	return { client, requests };
};

describe('requests', () => {
	it.each(['addRepos', 'removeRepos'] as const)('%s() posts the DIDs', async (method) => {
		const { client, requests } = setup(() => new Response());

		await client[method]([DID]);

		const [request] = requests;
		expect(request).toMatchObject({
			method: 'POST',
			url: `http://tap.test:2480/repos/${method === 'addRepos' ? 'add' : 'remove'}`,
		});
		expect(request!.headers.get('content-type')).toBe('application/json');
		expect(request!.headers.has('authorization')).toBe(false);
		await expect(request!.json()).resolves.toEqual({ dids: [DID] });
	});

	it('resolveDid() returns the document, or null when there is none', async () => {
		const document = { '@context': ['https://www.w3.org/ns/did/v1'], id: DID };
		const { client, requests } = setup(() => Response.json(document));

		await expect(client.resolveDid(DID)).resolves.toEqual(document);
		expect(requests[0]!.url).toBe(`http://tap.test:2480/resolve/${DID}`);

		const missing = setup(() => new Response(null, { status: 404 }));
		await expect(missing.client.resolveDid(DID)).resolves.toBe(null);
	});

	it('getRepoInfo() returns the repository state', async () => {
		const { client, requests } = setup(() => Response.json(REPO_INFO));

		await expect(client.getRepoInfo(DID)).resolves.toEqual(REPO_INFO);
		expect(requests[0]!.url).toBe(`http://tap.test:2480/info/${DID}`);
	});

	it.each([
		['addRepos', (client: TapClient) => client.addRepos([DID])],
		['removeRepos', (client: TapClient) => client.removeRepos([DID])],
		['resolveDid', (client: TapClient) => client.resolveDid(DID)],
		['getRepoInfo', (client: TapClient) => client.getRepoInfo(DID)],
	])('%s() authenticates, and throws when the request fails', async (_name, call) => {
		const { client, requests } = setup(() => new Response(null, { status: 503 }), 'hunter2');

		await expect(call(client)).rejects.toThrow('503');
		// `admin:hunter2`, base64
		expect(requests[0]!.headers.get('authorization')).toBe('Basic YWRtaW46aHVudGVyMg==');
	});

	it('validates what the server returns', async () => {
		const { client } = setup(() => Response.json({ did: DID }));

		await expect(client.resolveDid(DID)).rejects.toThrow(ValiError);
		await expect(client.getRepoInfo(DID)).rejects.toThrow(ValiError);
	});
});

describe('subscribe()', () => {
	it('connects to the channel using the same credentials', async () => {
		await using server = await startServer();
		const client = new TapClient({ url: server.url.replace('ws:', 'http:'), adminPassword: 'hunter2' });

		const events = client.subscribe()[Symbol.asyncIterator]();
		const { url, headers } = await server.accept();

		expect(url.pathname).toBe('/channel');
		expect(headers.authorization).toBe('Basic YWRtaW46aHVudGVyMg==');

		await events.return?.();
	});

	it('uses a secure connection when the service does', () => {
		const client = new TapClient({ url: 'https://tap.test' });

		expect(client.subscribe().getOptions().url).toBe('wss://tap.test/channel');
	});
});

it('rejects services that are not reachable over http', () => {
	expect(() => new TapClient({ url: 'ws://tap.test' })).toThrow('invalid url protocol');
});
