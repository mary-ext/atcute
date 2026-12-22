import { ClientResponseError } from '@atcute/client';
import type { Did } from '@atcute/lexicons/syntax';
import { SPACE_REMOVAL_RETENTION_MS } from '@atcute/space/checkpoint';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type Gate, createGate, didDoc, xrpcError } from './_test-util/authority.ts';
import { type FakeSpace, type FakeWriter, REVS, createSpace, op } from './_test-util/space.ts';
import { SpaceDelegationError, SpaceHostResolutionError } from './errors.ts';
import type { SpaceRepoHead, SpaceSyncOptions, SpaceWriterOutcome } from './reader.ts';

const HELLO = { text: 'hello' };
const WORLD = { text: 'world' };

/** a writer which has added a record since `{ a: HELLO }` at the first revision */
const CHANGED = { rev: REVS[1], records: { a: HELLO, b: WORLD }, ops: [op('b', null, WORLD)] };

let space: FakeSpace;

beforeEach(async () => {
	space = await createSpace();
});

/** adds writers which last changed in the order given */
const addWriters = async <T extends string>(
	writers: Record<T, Parameters<FakeSpace['addWriter']>[1]>,
): Promise<Record<T, FakeWriter>> => {
	const entries = Object.entries<Parameters<FakeSpace['addWriter']>[1]>(writers);
	const added = await Promise.all(
		entries.map(async ([name, options], index) => {
			return [name, await space.addWriter(name, { spaceRev: REVS[index]!, ...options })] as const;
		}),
	);

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- has the same keys
	return Object.fromEntries(added) as Record<T, FakeWriter>;
};

/** runs a sync to its end */
const runSync = async (options?: SpaceSyncOptions, reader = space.reader) => {
	const sync = reader.sync(options);
	const outcomes: Record<Did, SpaceWriterOutcome> = {};
	for await (const outcome of sync) {
		outcomes[outcome.repo] = outcome;
	}

	return { outcomes, result: sync.result() };
};

const failing = (error: string, status = 400) => ({ intercept: () => xrpcError(error, status) });

describe('outcomes', () => {
	it('are given for every writer', async () => {
		const { alice, bob, carol } = await addWriters({ alice: {}, bob: { removed: true }, carol: {} });
		const { outcomes, result } = await runSync();

		expect(outcomes).toEqual({
			[alice.did]: {
				type: 'synced',
				repo: alice.did,
				spaceRev: REVS[0],
				result: expect.objectContaining({ type: 'snapshot' }),
			},
			[bob.did]: { type: 'removed', repo: bob.did, spaceRev: REVS[1] },
			[carol.did]: {
				type: 'synced',
				repo: carol.did,
				spaceRev: REVS[2],
				result: expect.objectContaining({ type: 'snapshot' }),
			},
		});
		expect(result).toEqual({
			type: 'completed',
			complete: true,
			writers: [alice.did, carol.did],
			failed: [],
			checkpoint: { spaceRev: REVS[2], seenAt: expect.any(Number) },
		});
	});

	it('leave out writers which are already up to date', async () => {
		const writers = await addWriters({
			same: { records: { a: HELLO } },
			ahead: {},
			// at the same revision, but with other records
			diverged: { records: { a: WORLD } },
			behind: CHANGED,
		});
		const { same, ahead, diverged, behind } = writers;

		const heads: Record<Did, SpaceRepoHead> = {
			[same.did]: await same.headOf(REVS[0], { a: HELLO }),
			[ahead.did]: await ahead.headOf(REVS[1], {}),
			[diverged.did]: await diverged.headOf(REVS[0], { a: HELLO }),
			[behind.did]: await behind.headOf(REVS[0], { a: HELLO }),
		};
		const { outcomes, result } = await runSync({ head: (repo) => heads[repo] });

		expect(outcomes).toEqual({
			[diverged.did]: expect.objectContaining({ result: expect.objectContaining({ type: 'snapshot' }) }),
			[behind.did]: expect.objectContaining({ result: expect.objectContaining({ type: 'changes' }) }),
		});
		expect(same.requests).toEqual([]);
		expect(ahead.requests).toEqual([]);

		// they're still part of the space
		expect(result).toMatchObject({
			writers: [same.did, ahead.did, diverged.did, behind.did],
			checkpoint: { spaceRev: REVS[3] },
		});
	});

	it('tell unavailable writers from failures', async () => {
		const { deactivated, missing, unreachable, broken, keyless } = await addWriters({
			deactivated: failing('RepoDeactivated'),
			missing: failing('SpaceNotFound', 404),
			unreachable: { intercept: () => Promise.reject(new Error('connection reset')) },
			broken: failing('UpstreamTimeout', 503),
			keyless: {},
		});
		keyless.document = () => didDoc(keyless.did, { pds: keyless.pds });

		const { outcomes, result } = await runSync();

		expect(outcomes).toMatchObject({
			[deactivated.did]: { type: 'unavailable', reason: 'deactivated' },
			[missing.did]: { type: 'unavailable', reason: 'space_not_found' },
			[unreachable.did]: { type: 'failed', error: { message: 'connection reset' } },
			[broken.did]: { type: 'failed', error: expect.any(ClientResponseError) },
			[keyless.did]: {
				type: 'unavailable',
				reason: 'no_kem_key',
				error: expect.any(SpaceHostResolutionError),
			},
		});
		expect(result).toMatchObject({ failed: [unreachable.did, broken.did] });
	});
});

const expired = () => ({ spaceRev: REVS[4], seenAt: Date.now() - SPACE_REMOVAL_RETENTION_MS - 1_000 });

describe('checkpoint', () => {
	it('stops before the first failure', async () => {
		const seenAt = Date.now() - 60_000;
		await addWriters({ seen: {}, removed: { removed: true }, failed: failing('Oops', 503), last: {} });

		const { result } = await runSync({ checkpoint: { spaceRev: REVS[0], seenAt } });
		// the time stays as well, for removals past the failure to be seen again
		expect(result).toMatchObject({ complete: false, checkpoint: { spaceRev: REVS[1], seenAt } });
	});

	it.each([
		{ name: 'leaves out the revision if the first writer fails', failed: 0, spaceRev: undefined },
		{ name: 'goes back to before the failure', failed: 1, spaceRev: REVS[0] },
	])('$name in a full sync', async ({ failed, spaceRev }) => {
		await addWriters({
			alice: failed === 0 ? failing('Oops', 503) : {},
			bob: failed === 1 ? failing('Oops', 503) : {},
		});

		// starts over, so the revision in here must not be carried over
		const { result } = await runSync({ checkpoint: expired() });
		expect(result).toMatchObject({ complete: true });
		expect(result).toHaveProperty('checkpoint', { spaceRev, seenAt: expect.any(Number) });
	});
});

describe('an unavailable space', () => {
	it.each([
		['SpaceDeleted', { type: 'deleted' }],
		['SpaceNotFound', { type: 'denied', reason: 'not_found' }],
		['RepoTakendown', { type: 'suspended', reason: 'takendown' }],
	])('ends the sync on %s, whether listing or midway through', async (error, expected) => {
		const cancelled = Promise.withResolvers<void>();
		const underway = createGate();
		await addWriters({
			alice: {
				async intercept() {
					await underway.entered;
					return xrpcError('CredentialRevoked', 401);
				},
			},
			bob: {
				async intercept(_method, request) {
					await underway.pass(request.signal).catch(() => cancelled.resolve());
				},
			},
		});

		space.authority.intercept = () => (space.authority.calls.length > 1 ? xrpcError(error) : undefined);
		await expect(runSync()).resolves.toEqual({ outcomes: {}, result: expected });
		// writers still being synced are given up on
		await cancelled.promise;

		space.interceptList = () => xrpcError(error);
		await expect(runSync()).resolves.toEqual({ outcomes: {}, result: expected });
	});

	it('throws on other errors', async () => {
		space.interceptList = () => xrpcError('InternalServerError', 500);
		await expect(runSync()).rejects.toThrow(ClientResponseError);
	});
});

/** makes every writer wait at a gate of its own */
const addGated = async (names: string[]) => {
	const gates: Gate[] = [];
	const signals: AbortSignal[] = [];
	const writers = await addWriters(
		Object.fromEntries(
			names.map((name) => {
				const gate = createGate();
				gates.push(gate);
				return [
					name,
					{
						intercept(_method: string, request: Request) {
							signals.push(request.signal);
							return gate.pass(request.signal);
						},
					},
				];
			}),
		),
	);

	return { gates, signals, writers: names.map((name) => writers[name]!) };
};

describe('iteration', () => {
	it('syncs a limited number of writers at a time', async () => {
		const { gates, writers } = await addGated(['alice', 'bob', 'carol']);
		const started = () => writers.map((writer) => writer.requests.length);

		const syncing = runSync({ concurrency: 2 });
		await Promise.all([gates[0]!.entered, gates[1]!.entered]);
		expect(started()).toEqual([1, 1, 0]);

		gates[1]!.release();
		await gates[2]!.entered;
		expect(started()).toEqual([1, 1, 1]);

		gates[0]!.release();
		gates[2]!.release();
		await expect(syncing).resolves.toMatchObject({ result: { type: 'completed', failed: [] } });
	});

	it('cancels remaining writers when the consumer stops', async () => {
		const { gates, signals } = await addGated(['alice', 'bob']);
		const sync = space.reader.sync({ concurrency: 2 });
		const outcomes = sync[Symbol.asyncIterator]();

		const first = outcomes.next();
		await Promise.all(gates.map((gate) => gate.entered));
		gates[0]!.release();
		await first;
		await outcomes.return!();

		expect(signals[1]!.aborted).toBe(true);
		expect(() => sync.result()).toThrow('not finished');
	});

	it('rejects with the abort reason', async () => {
		const { gates } = await addGated(['alice']);
		const controller = new AbortController();
		const reason = new Error('sync cancelled');

		const syncing = runSync({ signal: controller.signal });
		await gates[0]!.entered;
		controller.abort(reason);

		await expect(syncing).rejects.toBe(reason);
	});

	it('only happens once', async () => {
		const sync = space.reader.sync();
		expect(() => sync.result()).toThrow('not finished');

		for await (const _outcome of sync) {
			// there are no writers
		}

		expect(sync.result()).toMatchObject({ type: 'completed' });
		expect(() => sync[Symbol.asyncIterator]()).toThrow('already been iterated');
	});

	it.each([0, 1.5])('rejects a concurrency of %d', (concurrency) => {
		expect(() => space.reader.sync({ concurrency })).toThrow(RangeError);
	});
});

describe('errors from the caller', () => {
	it('are thrown rather than counted as a failed writer', async () => {
		const error = new Error('local database offline');
		const fail = () => {
			throw error;
		};
		const { alice } = await addWriters({
			alice: CHANGED,
		});
		const head = await alice.headOf(REVS[0], { a: HELLO });

		await expect(runSync({ head: fail })).rejects.toBe(error);
		await expect(runSync({ head: () => head, lookup: fail })).rejects.toBe(error);
		await expect(runSync({ head: () => ({ rev: REVS[0], state: new Uint8Array(10) }) })).rejects.toThrow(
			TypeError,
		);
	});

	it('include failing to get a delegation token midway through', async () => {
		const delegationTokenProvider = vi
			.fn(async (): Promise<string | undefined> => 'delegation')
			.mockResolvedValueOnce('delegation')
			.mockRejectedValue(new Error('session expired'));

		space = await createSpace({ delegationTokenProvider });
		await addWriters({ alice: { intercept: () => xrpcError('CredentialRevoked', 401) } });

		await expect(runSync()).rejects.toThrow(SpaceDelegationError);
	});
});
