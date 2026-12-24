import type { Did } from '@atcute/lexicons';

import { describe, expect, it, vi } from 'vitest';

import {
	OTHER_DID,
	TEST_DID,
	TEST_ISSUER,
	TEST_PDS,
	makeSession,
	postChannelMessage,
	useTestEnv,
} from './_test-util/harness.ts';
import { generateDpopKey } from './crypto.ts';
import {
	deleteSessionRecord,
	deleteState,
	getDpopNonce,
	initStore,
	listSessionKeys,
	readSessionRecord,
	readState,
	setDpopNonce,
	watchSessions,
	writeSessionRecord,
	writeState,
} from './store.ts';
import type { Session } from './types.ts';

const env = useTestEnv();

describe('store: sessions', () => {
	it('writes, reads, increments revision across delete+recreate, and deletes sessions', async () => {
		const s1 = await makeSession({ access: 'tok-1' });
		writeSessionRecord(TEST_DID, s1);

		const r1 = readSessionRecord(TEST_DID)!;
		expect(r1.value.token.access).toBe('tok-1');

		const s2 = await makeSession({ access: 'tok-2' });
		writeSessionRecord(TEST_DID, s2);
		const r2 = readSessionRecord(TEST_DID)!;
		expect(r2.value.token.access).toBe('tok-2');
		expect(r2.revision).toBeGreaterThan(r1.revision);

		deleteSessionRecord(TEST_DID);
		expect(readSessionRecord(TEST_DID)).toBeUndefined();

		const s3 = await makeSession({ access: 'tok-3' });
		writeSessionRecord(TEST_DID, s3);
		const r3 = readSessionRecord(TEST_DID)!;
		expect(r3.revision).toBeGreaterThan(r2.revision);
	});

	it('reads v2 localStorage sessions (with legacy metadata fields or missing revision) and ignores non-DID/corrupted keys', async () => {
		const session = await makeSession();
		env.localStore.setItem(
			`${env.storagePrefix}:sessions:${TEST_DID}`,
			JSON.stringify({
				value: {
					...session,
					info: {
						...session.info,
						server: {
							...session.info.server,
							authorization_endpoint: `${TEST_ISSUER}/oauth/authorize`,
							pushed_authorization_request_endpoint: `${TEST_ISSUER}/oauth/par`,
							introspection_endpoint: `${TEST_ISSUER}/oauth/introspect`,
						},
					},
				},
				expiresAt: null,
			}),
		);
		env.localStore.setItem(`${env.storagePrefix}:sessions:not-a-did`, JSON.stringify({ value: session }));
		env.localStore.setItem(`${env.storagePrefix}:sessions:${OTHER_DID}`, '{broken json');
		env.localStore.setItem(`${env.storagePrefix}:other:foo`, 'bar');

		const record = readSessionRecord(TEST_DID);
		expect(record?.value.token.access).toBe('access-1');
		expect(record?.revision).toBe(0);
		expect(readSessionRecord(OTHER_DID)).toBeUndefined();
		expect(listSessionKeys()).toEqual([TEST_DID]);
	});

	it('keeps unpersisted sessions in memory on write failure without broadcasting them', async () => {
		const received = Promise.withResolvers<unknown>();
		const peer = new BroadcastChannel(`${env.storagePrefix}:sync`);
		peer.addEventListener('message', (ev) => received.resolve(ev.data), { once: true });

		try {
			const session = await makeSession({ access: 'mem-only' });
			env.localStore.failWrites = true;

			expect(() => writeSessionRecord(TEST_DID, session)).toThrow();
			expect(readSessionRecord(TEST_DID)?.value.token.access).toBe('mem-only');
			expect(listSessionKeys()).toEqual([TEST_DID]);

			// messages arrive in order, so the first one would be about the failed write
			env.localStore.failWrites = false;
			writeSessionRecord(OTHER_DID, session);
			expect(await received.promise).toMatchObject({ key: OTHER_DID });
		} finally {
			peer.close();
		}
	});

	it('expires refresh-less sessions lazily while preserving sessions with refresh tokens', async () => {
		const ephemeral = await makeSession({ refresh: undefined, expires_at: Date.now() - 1_000 });
		writeSessionRecord(TEST_DID, ephemeral);

		expect(readSessionRecord(TEST_DID)).toBeUndefined();
		expect(env.localStore.getItem(`${env.storagePrefix}:sessions:${TEST_DID}`)).toBeNull();

		const refreshable = await makeSession({ refresh: 'ref-1', expires_at: Date.now() - 1_000 });
		writeSessionRecord(TEST_DID, refreshable);

		expect(readSessionRecord(TEST_DID)?.value.token.refresh).toBe('ref-1');
		expect(listSessionKeys()).toEqual([TEST_DID]);
	});

	it('does not skip valid sessions in listSessionKeys when an expired session precedes them in storage', async () => {
		const expired = await makeSession({ refresh: undefined, expires_at: Date.now() - 1_000 });
		const valid = await makeSession({ access: 'still-valid' }, { sub: OTHER_DID });

		// write directly to storage so the expired entry sits at index 0 before the valid entry at index 1
		env.localStore.setItem(
			`${env.storagePrefix}:sessions:${TEST_DID}`,
			JSON.stringify({ value: expired, expiresAt: Date.now() - 1_000, revision: 1 }),
		);
		env.localStore.setItem(
			`${env.storagePrefix}:sessions:${OTHER_DID}`,
			JSON.stringify({ value: valid, expiresAt: null, revision: 2 }),
		);

		expect(listSessionKeys()).toEqual([OTHER_DID]);
		expect(env.localStore.getItem(`${env.storagePrefix}:sessions:${TEST_DID}`)).toBeNull();
	});

	it('prunes expired unpersisted sessions in listSessionKeys', async () => {
		const expired = await makeSession({ refresh: undefined, expires_at: Date.now() - 1_000 });
		env.localStore.failWrites = true;
		expect(() => writeSessionRecord(TEST_DID, expired)).toThrow();
		env.localStore.failWrites = false;

		expect(listSessionKeys()).toEqual([]);
		expect(readSessionRecord(TEST_DID)).toBeUndefined();
	});

	it('returns empty list when localStorage reads throw', () => {
		env.localStore.failReads = true;
		expect(listSessionKeys()).toEqual([]);
		expect(readSessionRecord(TEST_DID)).toBeUndefined();
	});

	it('still reads stored sessions once the localStorage getter throws', async () => {
		// write directly to storage so there is no in-memory copy to fall back on
		env.localStore.setItem(
			`${env.storagePrefix}:sessions:${TEST_DID}`,
			JSON.stringify({ value: await makeSession(), expiresAt: null, revision: 1 }),
		);

		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			get() {
				throw new DOMException('', 'NS_ERROR_FAILURE');
			},
		});

		expect(readSessionRecord(TEST_DID)?.value.token.access).toBe('access-1');
		expect(listSessionKeys()).toEqual([TEST_DID]);
	});
});

describe('store: BroadcastChannel sync', () => {
	it('ingests newer revisions from peer tabs, ignores stale/equal/invalid messages, and handles deletions', async () => {
		const watched: Did[] = [];
		let notified = Promise.withResolvers<void>();
		const unwatch = watchSessions((sub) => {
			watched.push(sub);
			notified.resolve();
		});
		const resetWatcher = () => {
			watched.length = 0;
			notified = Promise.withResolvers<void>();
		};

		const peer = new BroadcastChannel(`${env.storagePrefix}:sync`);

		try {
			const base = await makeSession({ access: 'v1' });
			writeSessionRecord(TEST_DID, base);
			const baseRev = readSessionRecord(TEST_DID)!.revision;
			resetWatcher();

			// invalid messages are ignored
			postChannelMessage(peer, null);
			postChannelMessage(peer, { store: 'states', key: TEST_DID, envelope: null, revision: baseRev + 100 });
			postChannelMessage(peer, {
				store: 'sessions',
				key: 'not-a-did',
				envelope: null,
				revision: baseRev + 100,
			});

			// equal or older revision is ignored
			const staleSession: Session = { ...base, token: { ...base.token, access: 'stale' } };
			postChannelMessage(peer, {
				store: 'sessions',
				key: TEST_DID,
				envelope: { value: staleSession, expiresAt: null, revision: baseRev },
				revision: baseRev,
			});

			// newer revision wins over stale localStorage view and notifies watchers. messages arrive in order, so
			// a single notification means that all of the above were ignored
			const newerSession: Session = { ...base, token: { ...base.token, access: 'v2-from-peer' } };
			const nextRev = baseRev + 50;
			postChannelMessage(peer, {
				store: 'sessions',
				key: TEST_DID,
				envelope: { value: newerSession, expiresAt: null, revision: nextRev },
				revision: nextRev,
			});

			await notified.promise;
			expect(readSessionRecord(TEST_DID)?.value.token.access).toBe('v2-from-peer');
			expect(readSessionRecord(TEST_DID)?.revision).toBe(nextRev);
			expect(watched).toEqual([TEST_DID]);

			// delete broadcast clears observedSessions and notifies watchers
			env.localStore.removeItem(`${env.storagePrefix}:sessions:${TEST_DID}`);
			resetWatcher();
			postChannelMessage(peer, { store: 'sessions', key: TEST_DID, envelope: null, revision: 0 });

			await notified.promise;
			expect(readSessionRecord(TEST_DID)).toBeUndefined();
			expect(watched).toEqual([TEST_DID]);
		} finally {
			unwatch();
			peer.close();
		}
	});

	it('works when BroadcastChannel is unavailable', async () => {
		vi.stubGlobal('BroadcastChannel', undefined);
		initStore(env.storagePrefix);

		const session = await makeSession({ access: 'no-bc' });
		writeSessionRecord(TEST_DID, session);
		expect(readSessionRecord(TEST_DID)?.value.token.access).toBe('no-bc');

		deleteSessionRecord(TEST_DID);
		expect(readSessionRecord(TEST_DID)).toBeUndefined();
	});
});

describe('store: states', () => {
	it('writes, reads, deletes, expires after TTL, and sweeps expired/corrupted entries on write', async () => {
		const dpopKey = await generateDpopKey();
		const server = { issuer: TEST_ISSUER, token_endpoint: `${TEST_ISSUER}/oauth/token` };

		vi.useFakeTimers();
		try {
			// plant an expired state, a corrupted state, and a non-state key
			env.localStore.setItem(
				`${env.storagePrefix}:states:expired-sid`,
				JSON.stringify({
					value: { dpopKey, metadata: server, verifier: 'old', state: null },
					expiresAt: Date.now() - 1_000,
				}),
			);
			env.localStore.setItem(`${env.storagePrefix}:states:corrupt-sid`, '{bad json');
			env.localStore.setItem(`${env.storagePrefix}:unrelated`, 'keep-me');

			writeState('fresh-sid', { dpopKey, metadata: server, verifier: 'v1', state: { from: '/' } });

			expect(env.localStore.getItem(`${env.storagePrefix}:states:expired-sid`)).toBeNull();
			expect(env.localStore.getItem(`${env.storagePrefix}:states:corrupt-sid`)).toBeNull();
			expect(env.localStore.getItem(`${env.storagePrefix}:unrelated`)).toBe('keep-me');
			expect(readState('fresh-sid')?.verifier).toBe('v1');

			// advance past 10 minute state TTL
			vi.advanceTimersByTime(10 * 60 * 1_000 + 1);
			expect(readState('fresh-sid')).toBeUndefined();
			expect(env.localStore.getItem(`${env.storagePrefix}:states:fresh-sid`)).toBeNull();

			// explicit deleteState removes entry
			writeState('del-sid', { dpopKey, metadata: server, verifier: 'v2', state: null });
			deleteState('del-sid');
			expect(readState('del-sid')).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('store: dpop nonces', () => {
	it('persists nonces (including empty sentinel and values with newlines) in sessionStorage across cache resets', () => {
		setDpopNonce(TEST_PDS, 'nonce-abc');
		setDpopNonce('https://empty.example.com', '');
		setDpopNonce('https://nl.example.com', 'line1\nline2');

		initStore(env.storagePrefix);

		expect(getDpopNonce(TEST_PDS)?.value).toBe('nonce-abc');
		expect(getDpopNonce('https://empty.example.com')?.value).toBe('');
		expect(getDpopNonce('https://nl.example.com')?.value).toBe('line1\nline2');
	});

	it('ignores malformed sessionStorage entries and falls back to memory when sessionStorage throws', () => {
		env.sessionStore.setItem(`${env.storagePrefix}:nonce:https://no-sep.example.com`, '123456');
		env.sessionStore.setItem(`${env.storagePrefix}:nonce:https://nan.example.com`, 'not-a-number\nval');

		expect(getDpopNonce('https://no-sep.example.com')).toBeUndefined();
		expect(getDpopNonce('https://nan.example.com')).toBeUndefined();

		env.sessionStore.failWrites = true;
		env.sessionStore.failReads = true;

		setDpopNonce(TEST_PDS, 'in-memory-nonce');
		expect(getDpopNonce(TEST_PDS)?.value).toBe('in-memory-nonce');
		expect(getDpopNonce('https://missing.example.com')).toBeUndefined();
	});

	it('handles cache eviction (>64 origins) while retaining sessionStorage backing', () => {
		setDpopNonce('https://origin-0.example.com', 'nonce-0');
		for (let idx = 1; idx <= 70; idx++) {
			setDpopNonce(`https://origin-${idx}.example.com`, `nonce-${idx}`);
		}

		expect(getDpopNonce('https://origin-0.example.com')?.value).toBe('nonce-0');
		expect(getDpopNonce('https://origin-70.example.com')?.value).toBe('nonce-70');
	});
});
