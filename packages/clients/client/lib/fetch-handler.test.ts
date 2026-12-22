import { expect, it, vi } from 'vitest';

import { buildFetchHandler, simpleFetchHandler } from './fetch-handler.ts';

it('binds handler objects', async () => {
	const session = {
		token: 'secret',
		async handle(pathname: string) {
			return new Response(`${this.token} ${pathname}`);
		},
	};

	const response = await buildFetchHandler(session)('/xrpc/com.example.method', {});
	await expect(response.text()).resolves.toBe('secret /xrpc/com.example.method');
});

it('resolves requests against the service', async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
	const init = { method: 'get' };

	await simpleFetchHandler({ service: 'https://pds.example.com/ignored', fetch })('/xrpc/a.b.c?d=1', init);
	expect(fetch).toHaveBeenCalledWith('https://pds.example.com/xrpc/a.b.c?d=1', init);
});
