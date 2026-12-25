import { describe, expect, it, vi } from 'vitest';

import type { TapEvent } from './events.ts';
import { type Batch, Scheduler } from './scheduler.ts';

const ALICE = 'did:web:alice.test';
const BOB = 'did:web:bob.test';

const record = (id: number, rkey = `${id}`, did: typeof ALICE | typeof BOB = ALICE): TapEvent => ({
	kind: 'record',
	operation: 'delete',
	id,
	did,
	collection: 'com.example.post',
	rkey,
	uri: `at://${did}/com.example.post/${rkey}`,
	rev: '3l3qo2vutsw2b',
	live: false,
});

const identity = (id: number, did: typeof ALICE | typeof BOB = ALICE): TapEvent => {
	return { kind: 'identity', id, did, active: true, status: 'active' };
};

const setup = (events: TapEvent[], maxBatchSize = 1) => {
	const onOutdated = vi.fn((_event: TapEvent) => {});
	const scheduler = new Scheduler({ maxBatchSize, onOutdated });

	for (const event of events) {
		scheduler.add(event);
	}

	/** takes everything that can be handled at the same time */
	const takeAll = (): Batch[] => {
		const batches: Batch[] = [];
		for (let batch = scheduler.take(); batch !== undefined; batch = scheduler.take()) {
			batches.push(batch);
		}
		return batches;
	};

	return { scheduler, takeAll, outdated: () => onOutdated.mock.calls.map(([event]) => event.id) };
};

const idsOf = (batches: readonly Batch[]) => batches.map((batch) => batch.map((event) => event.id));

describe('conflicts', () => {
	it('allows different records at the same time', () => {
		const { takeAll } = setup([record(1), record(2), record(3, '1', BOB)]);
		expect(idsOf(takeAll())).toEqual(expect.arrayContaining([[1], [2], [3]]));
	});

	it('handles changes to a record one at a time', () => {
		const { scheduler, takeAll } = setup([record(1, 'a'), record(2, 'a')]);

		const first = takeAll();
		expect(idsOf(first)).toEqual([[1]]);

		scheduler.finish(first[0]!);
		expect(idsOf(takeAll())).toEqual([[2]]);
	});

	it('handles identity events on their own within a repository', () => {
		const { scheduler, takeAll } = setup([record(1), identity(2), record(3), record(4, 'a', BOB)]);

		const first = takeAll();
		expect(idsOf(first)).toEqual([[1], [4]]);

		scheduler.finish(first[0]!);
		const second = takeAll();
		expect(idsOf(second)).toEqual([[2]]);

		scheduler.finish(second[0]!);
		expect(idsOf(takeAll())).toEqual([[3]]);
	});

	it('does not count blocked repositories as ready', () => {
		const { scheduler, takeAll } = setup([identity(1), record(2), record(3)]);
		expect(scheduler.readySize).toBe(3);

		const [batch] = takeAll();
		expect(scheduler.readySize).toBe(0);

		scheduler.finish(batch!);
		expect(scheduler.readySize).toBe(2);
	});
});

describe('order', () => {
	it('sorts events that are waiting', () => {
		const { scheduler, takeAll } = setup([identity(3), identity(1), identity(2)]);
		const [batch] = takeAll();

		expect(idsOf([batch!])).toEqual([[1]]);
		scheduler.finish(batch!);
		expect(idsOf(takeAll())).toEqual([[2]]);
	});

	it.each([
		['record', record(2, 'a'), record(1, 'a')],
		['account', identity(2), identity(1)],
	])('leaves out events if a newer one was handled for the same %s', (_name, newer, older) => {
		const { outdated, scheduler, takeAll } = setup([newer]);
		scheduler.finish(takeAll()[0]!);

		scheduler.add(older);
		scheduler.add(record(3));
		expect(idsOf(takeAll())).toEqual([[3]]);
		expect(outdated()).toEqual([1]);
	});

	it('ignores events that are still held, and leaves out ones that were just handled', () => {
		const { outdated, scheduler, takeAll } = setup([record(1), record(1)]);
		const batches = takeAll();
		expect(idsOf(batches)).toEqual([[1]]);

		scheduler.add(record(1));
		scheduler.finish(batches[0]!);
		expect(takeAll()).toEqual([]);
		expect(outdated()).toEqual([]);

		scheduler.add(record(1));
		expect(takeAll()).toEqual([]);
		expect(outdated()).toEqual([1]);
	});

	it('accepts reused IDs after a reset', () => {
		const { scheduler, takeAll } = setup([record(5, 'a')]);
		scheduler.finish(takeAll()[0]!);

		scheduler.reset();
		scheduler.add(record(1, 'a'));
		expect(idsOf(takeAll())).toEqual([[1]]);
	});

	it('takes turns between repositories', () => {
		const events = [record(1), record(2), record(3), record(4, 'a', BOB), record(5, 'b', BOB)];
		expect(idsOf(setup(events).takeAll())).toEqual([[1], [4], [2], [5], [3]]);
	});
});

describe('batches', () => {
	it('are filled from multiple repositories', () => {
		const { takeAll } = setup([record(1), record(2), record(3, 'a', BOB), record(4, 'b', BOB)], 3);
		expect(idsOf(takeAll())).toEqual([[1, 2, 3], [4]]);
	});

	it('can contain conflicting events, in order', () => {
		const { scheduler, takeAll } = setup([record(2, 'a'), record(1, 'a'), identity(3), record(4)], 3);

		const first = takeAll();
		expect(idsOf(first)).toEqual([[1, 2, 3]]);

		scheduler.finish(first[0]!);
		expect(idsOf(takeAll())).toEqual([[4]]);
	});

	it('are taken one event at a time after splitting them', () => {
		const { scheduler, takeAll } = setup([record(1, 'a'), record(2, 'a'), record(3)], 3);
		const [failed] = takeAll();

		scheduler.add(record(4));
		scheduler.add(record(5));
		scheduler.split(failed!);

		// the second one waits for the first, and blocks what comes after it
		const [first, ...rest] = takeAll();
		expect(idsOf([first!, ...rest])).toEqual([[1]]);

		scheduler.finish(first!);
		expect(idsOf(takeAll())).toEqual([[2], [3], [4, 5]]);
	});

	it('do not mix retried events with others', () => {
		const { scheduler, takeAll } = setup([record(2), record(3)], 3);
		const [failed] = takeAll();

		scheduler.add(record(1));
		scheduler.split(failed!);
		expect(idsOf(takeAll())).toEqual([[1], [2], [3]]);
	});
});

it('stays consistent with random events', () => {
	let seed = 1;
	const random = (max: number) => {
		seed = (seed * 48_271) % 2_147_483_647;
		return seed % max;
	};

	const dids = [ALICE, BOB] as const;
	const events = Array.from({ length: 5_000 }, (_, index) => {
		const did = dids[random(2)]!;
		return random(20) === 0 ? identity(index + 1, did) : record(index + 1, `${random(50)}`, did);
	});

	const { outdated, scheduler } = setup([], 4);
	const pending = [...events];
	const running: Batch[] = [];
	const handled: number[] = [];
	const latest = new Map<string, number>();

	while (pending.length > 0 || running.length > 0 || scheduler.readySize > 0) {
		for (let i = random(30); i > 0 && pending.length > 0; i--) {
			// shuffled, and sometimes sent again
			const index = random(Math.min(pending.length, 40));
			const event = random(5) === 0 ? pending[index]! : pending.splice(index, 1)[0]!;
			scheduler.add(event);
		}

		while (running.length < 8) {
			const batch = scheduler.take();
			if (batch === undefined) {
				break;
			}

			running.push(batch);
		}

		if (running.length > 0) {
			const [batch] = running.splice(random(running.length), 1);

			if (batch!.length > 1 && random(10) === 0) {
				scheduler.split(batch!);
				continue;
			}

			for (const event of batch!) {
				const subject = event.kind === 'record' ? event.uri : event.did;
				expect(event.id).toBeGreaterThan(latest.get(subject) ?? 0);
				latest.set(subject, event.id);
				handled.push(event.id);
			}
			scheduler.finish(batch!);
		}
	}

	const acknowledged = new Set([...handled, ...outdated()]);
	expect(new Set(handled).size).toBe(handled.length);
	expect(acknowledged.size).toBe(events.length);
	expect(scheduler.readySize).toBe(0);
});
