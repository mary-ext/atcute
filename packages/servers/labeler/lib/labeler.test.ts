import { encode, fromBytes } from '@atcute/cbor';
import { P256PrivateKeyExportable, type PrivateKey } from '@atcute/crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { FutureCursorError } from './errors.ts';
import { Labeler } from './labeler.ts';
import { MemoryLabelStore } from './memory-label-store.ts';

const POST = 'at://did:plc:alice/app.bsky.feed.post/1';

let signingKey: PrivateKey;

beforeAll(async () => {
	signingKey = await P256PrivateKeyExportable.createKeypair();
});

const setup = () => {
	const store = new MemoryLabelStore();
	const labeler = new Labeler({ serviceDid: 'did:plc:labeler', signingKey, store });

	return { labeler, store };
};

describe('applyLabels()', () => {
	it('signs and stores labels', async () => {
		const { labeler, store } = setup();

		const labels = await labeler.applyLabels(
			[
				{ uri: POST, value: 'spam', cid: 'bafyreidwaivazkwu67xztlmuobx35hs2lnfh3kolmgfmucldvhd3sgzcqi' },
				{ uri: POST, value: 'spam', negate: true, issuedAt: '2026-02-23T00:00:00Z' },
			],
			{ issuedAt: '2026-02-22T00:00:00Z', expiresAt: '2026-03-22T00:00:00Z' },
		);

		const common = { src: 'did:plc:labeler', uri: POST, val: 'spam', ver: 1, exp: '2026-03-22T00:00:00Z' };
		const expected = [
			{
				...common,
				cid: 'bafyreidwaivazkwu67xztlmuobx35hs2lnfh3kolmgfmucldvhd3sgzcqi',
				cts: '2026-02-22T00:00:00Z',
			},
			{ ...common, neg: true, cts: '2026-02-23T00:00:00Z' },
		];

		expect(labels).toHaveLength(2);
		for (const [index, { sig, ...label }] of labels.entries()) {
			expect(label).toEqual(expected[index]);
			// signatures cover the label as it's sent, without its signature
			await expect(signingKey.verify(fromBytes(sig), encode(expected[index]))).resolves.toBe(true);
		}

		expect(await store.listLabelEvents({})).toEqual([
			{ seq: 1, labels: [labels[0]] },
			{ seq: 2, labels: [labels[1]] },
		]);
	});

	it('does nothing for an empty batch', async () => {
		const { labeler, store } = setup();

		await expect(labeler.applyLabels([])).resolves.toEqual([]);
		await expect(store.getLatestSeq()).resolves.toBe(null);
	});
});

describe('subscribeLabels()', () => {
	it('backfills, then streams live events until aborted', async () => {
		const { labeler } = setup();
		await labeler.applyLabel({ uri: POST, value: 'spam' });

		const controller = new AbortController();
		const events = labeler.subscribeLabels({ cursor: 0, signal: controller.signal });

		await expect(events.next()).resolves.toMatchObject({ value: { seq: 1 } });

		const live = events.next();
		await labeler.applyLabel({ uri: POST, value: 'rude' });
		await expect(live).resolves.toMatchObject({ value: { seq: 2, labels: [{ val: 'rude' }] } });

		const pending = events.next();
		controller.abort();
		await expect(pending).resolves.toEqual({ done: true, value: undefined });
	});

	it('only streams live events without a cursor', async () => {
		const { labeler } = setup();
		await labeler.applyLabel({ uri: POST, value: 'spam' });

		const events = labeler.subscribeLabels({ signal: new AbortController().signal });
		const live = events.next();
		await labeler.applyLabel({ uri: POST, value: 'rude' });

		await expect(live).resolves.toMatchObject({ value: { seq: 2 } });
		await events.return?.();
	});

	it('rejects cursors ahead of the store', async () => {
		const { labeler } = setup();
		const events = labeler.subscribeLabels({ cursor: 1, signal: new AbortController().signal });

		await expect(events.next()).rejects.toThrow(FutureCursorError);
	});

	it('tolerates sequence gaps in the store', async () => {
		const { labeler, store } = setup();
		store.advanceSeq(3);
		await labeler.applyLabel({ uri: POST, value: 'spam' });

		const events = labeler.subscribeLabels({ cursor: 0, signal: new AbortController().signal });
		await expect(events.next()).resolves.toMatchObject({ value: { seq: 4 } });
		await events.return?.();
	});
});
