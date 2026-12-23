import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	CLIENT_ID,
	REDIRECT_URI,
	TEST_DID,
	TEST_ISSUER,
	TEST_PDS,
	makeSession,
	makeTokenResponse,
} from './_test-util/harness.ts';
import type { Peer } from './_test-util/peer.ts';
import { type ConfigureOAuthOptions, configureOAuth } from './config.ts';
import { getSession, getStoredSession, listStoredSessions, storeSession } from './sessions.ts';

let options: ConfigureOAuthOptions;
let frames: HTMLIFrameElement[];

beforeEach(() => {
	frames = [];
	options = {
		metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
		identityResolver: {
			resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: TEST_PDS }),
		},
		storageName: `atcute-test-${crypto.randomUUID()}`,
	};
	configureOAuth(options);
});

afterEach(() => {
	for (const frame of frames) {
		frame.remove();
	}

	localStorage.clear();
	sessionStorage.clear();
	vi.unstubAllGlobals();
});

/** opens another document on this origin, running its own copy of the client */
const openPeer = async (fetch: typeof globalThis.fetch): Promise<Peer> => {
	const frame = document.createElement('iframe');
	frames.push(frame);
	document.body.append(frame);

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the script below sets `peer`
	const window = frame.contentWindow as Window & typeof globalThis & { peer: Peer };
	window.fetch = fetch;

	const script = window.document.createElement('script');
	script.type = 'module';
	script.src = new URL('./_test-util/peer.ts', import.meta.url).href;

	const loaded = Promise.withResolvers<void>();
	script.addEventListener('load', () => loaded.resolve());
	script.addEventListener('error', () => loaded.reject(new Error(`peer failed to load`)));
	window.document.head.append(script);
	await loaded.promise;

	window.peer.configureOAuth(options);
	return window.peer;
};

/** authorization server that accepts each refresh token once, like the reference implementation */
const createTokenServer = (refresh: string) => {
	let current = refresh;
	let count = 0;

	return vi.fn<typeof globalThis.fetch>(async (input) => {
		const request = new Request(input);
		expect(request.url).toBe(`${TEST_ISSUER}/oauth/token`);

		const params = new URLSearchParams(await request.text());
		if (params.get('refresh_token') !== current) {
			return Response.json({ error: 'invalid_grant' }, { status: 400 });
		}

		count++;
		current = `ref-${count + 1}`;
		return makeTokenResponse({ access_token: `access-${count + 1}`, refresh_token: current });
	});
};

describe('sessions shared between documents', () => {
	it('spends a refresh token once when several documents refresh at the same time', async () => {
		const server = createTokenServer('ref-1');
		vi.stubGlobal('fetch', server);
		const peers = [await openPeer(server), await openPeer(server)];

		storeSession(TEST_DID, await makeSession({ refresh: 'ref-1', expires_at: Date.now() - 1_000 }));

		const sessions = await Promise.all([
			getSession(TEST_DID),
			...peers.map((peer) => peer.getSession(TEST_DID)),
		]);

		expect(sessions.map((session) => session.token.access)).toEqual(['access-2', 'access-2', 'access-2']);
		expect(server).toHaveBeenCalledOnce();
	});

	it('sees a session that another document stored or signed out of', async () => {
		const server = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 200 }));
		const peer = await openPeer(server);

		peer.storeSession(TEST_DID, await makeSession({ access: 'from-peer' }));
		expect(getStoredSession(TEST_DID)?.token.access).toBe('from-peer');

		await peer.signOut(TEST_DID);
		expect(getStoredSession(TEST_DID)).toBeUndefined();
		expect(listStoredSessions()).toEqual([]);
	});
});

describe('storage quota', () => {
	it('keeps a session usable in memory once localStorage is full', async () => {
		const onPersistError = vi.fn();
		configureOAuth({ ...options, onPersistError });

		for (let size = 4 * 1024 * 1024, idx = 0; size >= 1;) {
			try {
				localStorage.setItem(`filler-${idx++}`, 'x'.repeat(size));
			} catch {
				size = Math.floor(size / 2);
			}
		}

		storeSession(TEST_DID, await makeSession());

		expect(onPersistError).toHaveBeenCalledExactlyOnceWith(
			TEST_DID,
			expect.objectContaining({ name: 'QuotaExceededError' }),
		);
		expect(listStoredSessions()).toEqual([TEST_DID]);
		expect((await getSession(TEST_DID)).token.access).toBe('access-1');
	});
});
