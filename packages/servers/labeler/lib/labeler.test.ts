import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ComAtprotoLabelQueryLabels, ComAtprotoLabelSubscribeLabels } from '@atcute/atproto';
import { decode, decodeFirst, fromBytes } from '@atcute/cbor';
import { P256PrivateKeyExportable, type PrivateKey } from '@atcute/crypto';
import { InvalidRequestError, XRPCRouter, XRPCSubscriptionError, json } from '@atcute/xrpc-server';
import { createNodeWebSocket } from '@atcute/xrpc-server-node';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createSource, openDatabase, putLabel } from './_test-util/sqlite.ts';
import { signLabel, verifyLabel } from './label.ts';
import { type LabelMessage, Labeler } from './labeler.ts';
import type { LabelSource } from './source.ts';

const DID = 'did:plc:labeler';
const POST = 'at://did:plc:alice/app.bsky.feed.post/1';

let signingKey: PrivateKey;

beforeAll(async () => {
	signingKey = await P256PrivateKeyExportable.createKeypair();
});

const setup = () => {
	const db = openDatabase();
	const source = createSource(db);

	return { db, source, labeler: new Labeler({ did: DID, signingKey, source }) };
};

const post = (rkey: number) => `at://did:plc:alice/app.bsky.feed.post/${rkey}`;

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, idx) => from + idx);

const takeSeqs = async (messages: AsyncGenerator<LabelMessage>, count: number): Promise<number[]> => {
	const seqs: number[] = [];
	while (seqs.length < count) {
		const result = await messages.next();
		if (result.done) {
			break;
		}

		seqs.push(result.value.seq);
	}

	return seqs;
};

const query = async (labeler: Labeler, params: ComAtprotoLabelQueryLabels.$params) => {
	const { cursor, labels } = await labeler.query(params);
	return { cursor, uris: labels.map((label) => label.uri) };
};

describe('subscribe()', () => {
	it('sends labels after the cursor, then new ones until aborted', async () => {
		const { db, labeler } = setup();
		putLabel(db, { uri: post(1), val: 'spam' });
		putLabel(db, { uri: post(2), val: 'spam' });

		const controller = new AbortController();
		const messages = labeler.subscribe({ cursor: 1, signal: controller.signal });

		const { value } = await messages.next();
		expect(value).toMatchObject({
			$type: 'com.atproto.label.subscribeLabels#labels',
			seq: 2,
			labels: [{ ver: 1, src: DID, uri: post(2), val: 'spam' }],
		});
		await expect(verifyLabel(value!.labels[0]!, signingKey)).resolves.toBe(true);

		const live = messages.next();
		putLabel(db, { uri: post(3), val: 'spam' });
		labeler.notify();
		await expect(live).resolves.toMatchObject({ value: { seq: 3 } });

		const pending = messages.next();
		controller.abort();
		await expect(pending).resolves.toEqual({ done: true, value: undefined });
	});

	it('only sends new labels without a cursor', async () => {
		const { db, source, labeler } = setup();
		putLabel(db, { uri: post(1), val: 'spam' });

		const list = vi.spyOn(source, 'list');
		const live = labeler.subscribe({ signal: new AbortController().signal }).next();
		await vi.waitFor(() => expect(list).toHaveBeenCalled());

		putLabel(db, { uri: post(2), val: 'spam' });
		labeler.notify();
		await expect(live).resolves.toMatchObject({ value: { seq: 2 } });
	});

	it('sends large batches to every waiting subscriber', async () => {
		const { db, source, labeler } = setup();
		const { signal } = new AbortController();

		const list = vi.spyOn(source, 'list');
		const received = [1, 2].map(() => takeSeqs(labeler.subscribe({ signal }), 500));
		await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));

		for (let rkey = 1; rkey <= 500; rkey++) {
			putLabel(db, { uri: post(rkey), val: 'spam' });
		}
		labeler.notify();

		await expect(Promise.all(received)).resolves.toEqual([range(1, 500), range(1, 500)]);
	});

	it('neither misses nor repeats labels added while catching up', async () => {
		const { db, labeler } = setup();
		for (let rkey = 1; rkey <= 250; rkey++) {
			putLabel(db, { uri: post(rkey), val: 'spam' });
		}

		const messages = labeler.subscribe({ cursor: 0, signal: new AbortController().signal });
		const seqs: number[] = [];
		for (let rkey = 251; rkey <= 500; rkey++) {
			putLabel(db, { uri: post(rkey), val: 'spam' });
			labeler.notify();
			seqs.push(...(await takeSeqs(messages, 1)));
		}
		seqs.push(...(await takeSeqs(messages, 250)));

		expect(seqs).toEqual(range(1, 500));
	});

	it('reads once for each change', async () => {
		const { db, source, labeler } = setup();
		const list = vi.spyOn(source, 'list');
		const messages = labeler.subscribe({ cursor: 0, signal: new AbortController().signal });

		putLabel(db, { uri: post(1), val: 'spam' });
		await messages.next();
		const live = messages.next();
		putLabel(db, { uri: post(2), val: 'spam' });
		labeler.notify();
		await live;

		expect(list).toHaveBeenCalledTimes(2);
	});

	it('notices labels added during a read that finds nothing', async () => {
		const { db, source, labeler } = setup();
		const original = createSource(db);
		vi.spyOn(source, 'list').mockImplementationOnce(async (options) => {
			const rows = await original.list(options);
			putLabel(db, { uri: POST, val: 'spam' });
			labeler.notify();
			return rows;
		});

		const messages = labeler.subscribe({ signal: new AbortController().signal });
		await expect(messages.next()).resolves.toMatchObject({ value: { seq: 1 } });
	});

	it.each([
		['FutureCursor', 2],
		['InvalidRequest', -1],
	])('rejects with %s for a cursor of %i', async (error, cursor) => {
		const { db, labeler } = setup();
		putLabel(db, { uri: POST, val: 'spam' });

		const promise = labeler.subscribe({ cursor, signal: new AbortController().signal }).next();
		await expect(promise).rejects.toBeInstanceOf(XRPCSubscriptionError);
		await expect(promise).rejects.toMatchObject({ error });
	});

	it('ends when aborted before or during a read', async () => {
		const { db, source, labeler } = setup();
		putLabel(db, { uri: POST, val: 'spam' });

		const done = { done: true, value: undefined };
		await expect(labeler.subscribe({ cursor: 0, signal: AbortSignal.abort() }).next()).resolves.toEqual(done);

		const original = createSource(db);
		for (const cursor of [0, 1]) {
			const controller = new AbortController();
			vi.spyOn(source, 'list').mockImplementationOnce((options) => {
				controller.abort();
				return original.list(options);
			});

			await expect(labeler.subscribe({ cursor, signal: controller.signal }).next()).resolves.toEqual(done);
		}

		const controller = new AbortController();
		vi.spyOn(source, 'getLatestSeq').mockImplementationOnce(() => {
			controller.abort();
			return original.getLatestSeq();
		});
		await expect(labeler.subscribe({ cursor: 0, signal: controller.signal }).next()).resolves.toEqual(done);
	});

	it('stops listening once a subscription is over', async () => {
		const { db, source, labeler } = setup();
		putLabel(db, { uri: POST, val: 'spam' });

		const { signal } = new AbortController();
		const add = vi.spyOn(signal, 'addEventListener');
		const remove = vi.spyOn(signal, 'removeEventListener');

		const messages = labeler.subscribe({ cursor: 0, signal });
		await messages.next();
		await messages.return();

		vi.spyOn(source, 'list').mockRejectedValueOnce(new Error('database is gone'));
		await expect(labeler.subscribe({ cursor: 0, signal }).next()).rejects.toThrow('database is gone');

		expect(add).toHaveBeenCalledTimes(2);
		expect(remove.mock.calls).toEqual(add.mock.calls.map(([type, listener]) => [type, listener]));
	});
});

describe('query()', () => {
	it('matches patterns', async () => {
		const { db, labeler } = setup();
		for (const uri of ['at://a/_1', 'at://a/x1', 'at://a/%1', 'at://b/1', 'did:plc:a']) {
			putLabel(db, { uri, val: 'spam' });
		}

		const match = async (...uriPatterns: string[]) => (await query(labeler, { uriPatterns })).uris;

		await expect(match('at://a/x1', 'did:plc:a')).resolves.toEqual(['at://a/x1', 'did:plc:a']);
		await expect(match('at://a/*')).resolves.toEqual(['at://a/_1', 'at://a/x1', 'at://a/%1']);
		await expect(match('at://a/_*', 'at://b/1')).resolves.toEqual(['at://a/_1', 'at://b/1']);
		await expect(match('at://a/')).resolves.toEqual([]);
		await expect(match('at://b/1', '*')).resolves.toHaveLength(5);
	});

	it('leaves out the filter if everything matches', async () => {
		const { source, labeler } = setup();
		const list = vi.spyOn(source, 'list');

		await labeler.query({ uriPatterns: [POST, '*'] });
		expect(list).toHaveBeenLastCalledWith({ after: 0, limit: 50, uris: undefined });
	});

	it('returns pages', async () => {
		const { db, labeler } = setup();
		for (let rkey = 1; rkey <= 3; rkey++) {
			putLabel(db, { uri: post(rkey), val: 'spam' });
		}

		const first = await query(labeler, { uriPatterns: ['*'], limit: 2 });
		expect(first).toEqual({ cursor: '2', uris: [post(1), post(2)] });

		const second = await query(labeler, { uriPatterns: ['*'], limit: 2, cursor: first.cursor });
		expect(second).toEqual({ cursor: undefined, uris: [post(3)] });
	});

	it('accepts any cursor it returns', async () => {
		const seq = Number.MAX_SAFE_INTEGER;
		const list = vi.fn(() => [{ seq, uri: POST, val: 'spam', cts: '2026-02-22T00:00:00.000Z' }]);
		const labeler = new Labeler({ did: DID, signingKey, source: { getLatestSeq: () => seq, list } });

		const { cursor } = await query(labeler, { uriPatterns: ['*'], limit: 1 });
		await query(labeler, { uriPatterns: ['*'], limit: 1, cursor });
		expect(list).toHaveBeenLastCalledWith({ after: seq, limit: 1, uris: undefined });
	});

	it('returns nothing if only other labelers were asked for', async () => {
		const { db, labeler } = setup();
		putLabel(db, { uri: POST, val: 'spam' });

		const uriPatterns = ['*'];
		await expect(query(labeler, { uriPatterns, sources: ['did:plc:other'] })).resolves.toEqual({ uris: [] });
		await expect(query(labeler, { uriPatterns, sources: ['did:plc:other', DID] })).resolves.toEqual({
			uris: [POST],
		});
		await expect(query(labeler, { uriPatterns, sources: [] })).resolves.toEqual({ uris: [POST] });
	});

	it('rejects misplaced wildcards and invalid cursors', async () => {
		const { labeler } = setup();

		await expect(labeler.query({ uriPatterns: ['at://*/a'] })).rejects.toBeInstanceOf(InvalidRequestError);
		await expect(labeler.query({ uriPatterns: ['a**'] })).rejects.toBeInstanceOf(InvalidRequestError);
		for (const cursor of ['', '-1', '1.5', 'abc', '9007199254740992']) {
			await expect(labeler.query({ uriPatterns: ['*'], cursor })).rejects.toBeInstanceOf(InvalidRequestError);
		}
	});
});

describe('signatures', () => {
	const row = { seq: 1, uri: POST, val: 'spam', cts: '2026-02-22T00:00:00.000Z' };

	const createStaticSource = (sig?: Uint8Array): LabelSource => ({
		getLatestSeq: () => 1,
		list: ({ after }) => (after < 1 ? [{ ...row, sig }] : []),
	});

	it('uses stored signatures, which needs no key', async () => {
		const stored = await signLabel(DID, row, signingKey);
		const labeler = new Labeler({ did: DID, source: createStaticSource(fromBytes(stored.sig)) });

		const { labels } = await labeler.query({ uriPatterns: ['*'] });
		expect(labels).toEqual([stored]);
		await expect(verifyLabel(labels[0]!, signingKey)).resolves.toBe(true);
	});

	it('throws if there is neither a signature nor a key', async () => {
		const labeler = new Labeler({ did: DID, source: createStaticSource() });

		await expect(labeler.query({ uriPatterns: ['*'] })).rejects.toThrow('label 1 has no signature');
		await expect(
			labeler.subscribe({ cursor: 0, signal: new AbortController().signal }).next(),
		).rejects.toThrow('label 1 has no signature');
	});

	it('signs old labels with a new key once their signatures are cleared', async () => {
		const { db, source } = setup();
		const { sig } = await signLabel(DID, row, signingKey);
		db.prepare(`insert into labels (uri, val, cts, sig) values (?, ?, ?, ?)`).run(
			row.uri,
			row.val,
			row.cts,
			fromBytes(sig),
		);

		const newKey = await P256PrivateKeyExportable.createKeypair();
		const labeler = new Labeler({ did: DID, signingKey: newKey, source });
		const verify = async (key: PrivateKey) => {
			const { labels } = await labeler.query({ uriPatterns: ['*'] });
			return await verifyLabel(labels[0]!, key);
		};

		await expect(verify(signingKey)).resolves.toBe(true);
		db.exec(`update labels set sig = null`);
		await expect(verify(newKey)).resolves.toBe(true);
	});
});

describe('README recipe', () => {
	it('keeps one row for each label, which moves up when it changes', async () => {
		const { db, labeler } = setup();

		expect(putLabel(db, { uri: POST, val: 'spam' })).toBe(true);
		expect(putLabel(db, { uri: POST, val: 'spam' })).toBe(false);
		expect(putLabel(db, { uri: POST, val: 'rude' })).toBe(true);
		expect(putLabel(db, { uri: POST, val: 'spam', exp: '2030-01-01T00:00:00.000Z' })).toBe(true);
		expect(putLabel(db, { uri: POST, val: 'spam', neg: true })).toBe(true);
		expect(putLabel(db, { uri: POST, val: 'spam', neg: true })).toBe(false);

		const messages = labeler.subscribe({ cursor: 0, signal: new AbortController().signal });
		await expect(messages.next()).resolves.toMatchObject({ value: { seq: 2, labels: [{ val: 'rude' }] } });
		await expect(messages.next()).resolves.toMatchObject({
			value: { seq: 4, labels: [{ val: 'spam', neg: true }] },
		});
	});

	it('never reuses a sequence number', () => {
		const { db, source } = setup();
		putLabel(db, { uri: POST, val: 'spam' });
		db.exec(`delete from labels`);
		expect(source.getLatestSeq()).toBe(1);

		putLabel(db, { uri: POST, val: 'spam' });

		expect(source.getLatestSeq()).toBe(2);
	});

	it('serves labels written by another connection', async () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'atcute-labeler-'));
		const file = path.join(dir, 'labels.db');
		const reader = openDatabase(file);
		const writer = openDatabase(file);

		const labeler = new Labeler({ did: DID, signingKey, source: createSource(reader) });

		const ws = createNodeWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });
		router.addSubscription(ComAtprotoLabelSubscribeLabels, {
			handler: ({ params, signal }) => labeler.subscribe({ cursor: params.cursor, signal }),
		});
		router.addQuery(ComAtprotoLabelQueryLabels, {
			handler: async ({ params }) => json(await labeler.query(params)),
		});

		const server = createServer();
		ws.injectWebSocket(server, router);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const address = server.address();
		if (typeof address === 'string' || address === null) {
			throw new Error(`unexpected server address`);
		}

		const receive = async (cursor: number) => {
			const socket = new WebSocket(
				`ws://127.0.0.1:${address.port}/xrpc/com.atproto.label.subscribeLabels?cursor=${cursor}`,
			);
			socket.binaryType = 'arraybuffer';

			const { promise, resolve } = Promise.withResolvers<Uint8Array>();
			socket.onmessage = (ev) => resolve(new Uint8Array(ev.data));
			const [header, rest] = decodeFirst(await promise);

			socket.close();
			return { header, body: decode(rest) };
		};

		try {
			putLabel(writer, { uri: POST, val: 'spam' });
			labeler.notify();

			const { header, body } = await receive(0);
			expect(header).toEqual({ op: 1, t: '#labels' });
			expect(body).toMatchObject({ seq: 1, labels: [{ uri: POST, val: 'spam' }] });
			await expect(verifyLabel(body.labels[0], signingKey)).resolves.toBe(true);

			await expect(receive(2)).resolves.toMatchObject({
				header: { op: -1 },
				body: { error: 'FutureCursor' },
			});

			// labels have to make it through JSON as well
			const response = await router.fetch(
				new Request(`http://localhost/xrpc/com.atproto.label.queryLabels?uriPatterns=*`),
			);
			const { labels } = await response.json();
			await expect(verifyLabel(labels[0], signingKey)).resolves.toBe(true);
		} finally {
			server.close();
			server.closeAllConnections();
			reader.close();
			writer.close();
			rmSync(dir, { recursive: true });
		}
	});
});
