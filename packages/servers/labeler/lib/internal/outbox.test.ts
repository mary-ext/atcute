import { toBytes } from '@atcute/cbor';

import { SimpleEventEmitter } from '@mary-ext/simple-event-emitter';
import { describe, expect, it, vi } from 'vitest';

import { ConsumerTooSlowError } from '../errors.ts';
import { MemoryLabelStore } from '../memory-label-store.ts';
import type { LabelEvent, SignedLabel } from '../types.ts';

import { LabelerOutbox } from './outbox.ts';

const label: SignedLabel = {
	src: 'did:plc:labeler',
	uri: 'at://did:plc:alice/app.bsky.feed.post/1',
	val: 'spam',
	cts: '2026-02-22T00:00:00Z',
	ver: 1,
	sig: toBytes(new Uint8Array([1])),
};

/** sets up an outbox, along with a way to publish the event next in sequence */
const setup = async (options: { backlog: number; maxBufferSize?: number }) => {
	const store = new MemoryLabelStore();
	await store.appendLabels(Array.from({ length: options.backlog }, () => label));

	const emitter = new SimpleEventEmitter<[event: LabelEvent]>();
	const publish = async () => {
		const [event] = await store.appendLabels([label]);
		emitter.emit(event!);
	};

	const outbox = new LabelerOutbox(store, emitter, { pageSize: 4, maxBufferSize: options.maxBufferSize });
	return { store, emitter, outbox, publish };
};

/** runs `action` right before the store is read for the last time ahead of going live */
const beforeGoingLive = (store: MemoryLabelStore, action: () => Promise<unknown>) => {
	const listLabelEvents = store.listLabelEvents.bind(store);
	vi.spyOn(store, 'listLabelEvents').mockImplementation(async (options) => {
		// it's the only read without a limit
		if (options.limit === undefined) {
			await action();
		}

		return await listLabelEvents(options);
	});
};

const readSeqs = async (events: AsyncIterator<LabelEvent>, count: number): Promise<number[]> => {
	const seqs: number[] = [];
	while (seqs.length < count) {
		const { value } = await events.next();
		seqs.push(value.seq);
	}

	return seqs;
};

describe('LabelerOutbox', () => {
	it('pages through the backlog', async () => {
		const { outbox, store } = await setup({ backlog: 9 });
		const list = vi.spyOn(store, 'listLabelEvents');
		const events = outbox.events(0, new AbortController().signal);

		await expect(readSeqs(events, 9)).resolves.toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(list.mock.calls.slice(0, 2)).toEqual([[{ after: 0, limit: 4 }], [{ after: 4, limit: 4 }]]);

		await events.return?.();
	});

	it('delivers an event published while switching to live events once', async () => {
		const { outbox, store, publish } = await setup({ backlog: 3 });
		beforeGoingLive(store, publish);

		const events = outbox.events(0, new AbortController().signal);
		await expect(readSeqs(events, 4)).resolves.toEqual([1, 2, 3, 4]);

		const next = readSeqs(events, 1);
		await publish();
		await expect(next).resolves.toEqual([5]);

		await events.return?.();
	});

	it('buffers live events up to a limit', async () => {
		const { outbox, publish } = await setup({ backlog: 0, maxBufferSize: 2 });
		const events = outbox.events(undefined, new AbortController().signal);

		const first = readSeqs(events, 1);
		await publish();
		await expect(first).resolves.toEqual([1]);

		await publish();
		await publish();
		await expect(readSeqs(events, 2)).resolves.toEqual([2, 3]);

		await publish();
		await publish();
		await publish();
		await expect(events.next()).rejects.toThrow(ConsumerTooSlowError);
	});

	it.each(['during backfill', 'while switching to live events', 'once live'])(
		'stops listening when the consumer leaves %s',
		async (when) => {
			const { outbox, store, emitter, publish } = await setup({ backlog: 1 });
			// have something to deliver while switching
			beforeGoingLive(store, () => store.appendLabels([label]));

			const events = outbox.events(0, new AbortController().signal);
			await readSeqs(events, 1);

			if (when !== 'during backfill') {
				await readSeqs(events, 1);
				expect(emitter.hasListeners()).toBe(true);
			}

			if (when === 'once live') {
				const live = readSeqs(events, 1);
				await publish();
				await live;
			}

			await events.return?.();
			expect(emitter.hasListeners()).toBe(false);
		},
	);

	it('stops listening when the signal aborts', async () => {
		const { outbox, emitter, publish } = await setup({ backlog: 0 });
		const controller = new AbortController();
		const events = outbox.events(undefined, controller.signal);

		const first = readSeqs(events, 1);
		await publish();
		await first;

		const pending = events.next();
		expect(emitter.hasListeners()).toBe(true);
		controller.abort();

		await expect(pending).resolves.toEqual({ done: true, value: undefined });
		expect(emitter.hasListeners()).toBe(false);
	});

	it('stops listening when the store fails while switching to live events', async () => {
		const { outbox, store, emitter } = await setup({ backlog: 0 });
		vi.spyOn(store, 'listLabelEvents')
			.mockResolvedValueOnce([])
			.mockRejectedValueOnce(new Error('disk full'));

		const events = outbox.events(0, new AbortController().signal);

		await expect(events.next()).rejects.toThrow('disk full');
		expect(emitter.hasListeners()).toBe(false);
	});
});
