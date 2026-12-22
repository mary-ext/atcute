import { SpaceMacError, SpaceRepoVerificationError } from '@atcute/space';
import { LtHash } from '@atcute/space/lthash';

import { assert, beforeEach, describe, expect, it, vi } from 'vitest';

import { xrpcError } from './_test-util/authority.ts';
import {
	COLLECTION,
	type FakeOp,
	type FakeSpace,
	type FakeWriter,
	REVS,
	cidOf,
	createSpace,
	op,
} from './_test-util/space.ts';
import { SpaceRepoUnavailableError } from './errors.ts';
import type { SpaceRepoHead } from './reader.ts';

const [REV_1, REV_2, REV_3] = REVS;

const HELLO = { text: 'hello' };
const WORLD = { text: 'world' };
const UPDATED = { text: 'updated' };

let space: FakeSpace;
let alice: FakeWriter;
/** head of a reader which has seen `{ a: HELLO }` at the first revision */
let head: SpaceRepoHead;

beforeEach(async () => {
	space = await createSpace();
	alice = await space.addWriter('alice', { records: { a: HELLO } });
	head = await alice.headOf(REV_1, { a: HELLO });
});

/** changes the repository, along with the operations claimed to have done so */
const setRepo = (rev: FakeWriter['rev'], records: FakeWriter['records'], ops: FakeWriter['ops']) => {
	Object.assign(alice, { rev, records, ops });
};

describe('without a head', () => {
	it('fetches a snapshot', async () => {
		const result = await space.reader.syncRepo(alice.did);

		assert(result.type === 'snapshot');
		expect(result.records).toEqual([
			expect.objectContaining({ collection: COLLECTION, rkey: 'a', value: HELLO }),
		]);
		expect(LtHash.fromState(result.state).matchesDigest(result.commit.data)).toBe(true);
		expect(alice.calls).toEqual(['getRepo']);
	});
});

describe('with a head', () => {
	it('tells when nothing has changed', async () => {
		await expect(space.reader.syncRepo(alice.did, { head })).resolves.toMatchObject({
			type: 'unchanged',
			state: head.state,
		});
		expect(alice.calls).toEqual(['listRepoOps']);
	});

	it.each<{ name: string; records: FakeWriter['records']; ops: FakeOp[]; changes: object[] }>([
		{
			name: 'an update and a create',
			records: { a: UPDATED, b: WORLD },
			ops: [op('a', HELLO, UPDATED), op('b', null, WORLD)],
			changes: [
				{ type: 'put', rkey: 'a', prev: cidOf(HELLO), cid: cidOf(UPDATED), value: UPDATED },
				{ type: 'put', rkey: 'b', prev: null, cid: cidOf(WORLD), value: WORLD },
			],
		},
		{
			name: 'several operations on a record as one change',
			records: { b: UPDATED },
			ops: [
				// only the last value matters
				{ ...op('b', null, WORLD), value: undefined },
				op('a', HELLO, WORLD),
				op('b', WORLD, UPDATED, REV_3),
				op('a', WORLD, null, REV_3),
			],
			changes: [
				{ type: 'put', rkey: 'b', prev: null, cid: cidOf(UPDATED), value: UPDATED },
				{ type: 'delete', rkey: 'a', prev: cidOf(HELLO) },
			],
		},
		{
			name: 'nothing for a record created then deleted',
			records: { a: HELLO },
			ops: [op('b', null, WORLD), op('b', WORLD, null, REV_3)],
			changes: [],
		},
		{
			name: 'nothing for a record deleted then recreated',
			records: { a: HELLO },
			ops: [op('a', HELLO, null), op('a', null, HELLO, REV_3)],
			changes: [],
		},
		{ name: 'nothing for a new commit alone', records: { a: HELLO }, ops: [], changes: [] },
	])('gives $name', async ({ records, ops, changes }) => {
		setRepo(REV_3, records, ops);
		const lookup = vi.fn((_collection: string, rkey: string) => (rkey === 'a' ? cidOf(HELLO) : null));

		const result = await space.reader.syncRepo(alice.did, { head, lookup });

		assert(result.type === 'changes');
		expect(result.commit.rev).toBe(REV_3);
		expect(result.changes).toEqual(changes.map((change) => ({ collection: COLLECTION, ...change })));
		expect(LtHash.fromState(result.state).matchesDigest(result.commit.data)).toBe(true);
	});

	it('follows pages of operations', async () => {
		setRepo(REV_3, { a: HELLO, b: WORLD, c: UPDATED }, (cursor) => {
			return cursor === null
				? { ops: [op('b', null, WORLD)], cursor: 'next' }
				: { ops: [op('c', null, UPDATED, REV_3)] };
		});

		await expect(space.reader.syncRepo(alice.did, { head })).resolves.toMatchObject({
			type: 'changes',
			changes: [{ rkey: 'b' }, { rkey: 'c' }],
		});
		expect(alice.calls).toEqual(['listRepoOps', 'listRepoOps']);
	});

	it('rejects an invalid state before requesting anything', async () => {
		const invalid = { rev: REV_1, state: new Uint8Array(10) };

		await expect(space.reader.syncRepo(alice.did, { head: invalid })).rejects.toThrow(TypeError);
		expect(alice.calls).toEqual([]);
	});
});

const expectSnapshot = async (options?: Parameters<FakeSpace['reader']['syncRepo']>[1]) => {
	const result = await space.reader.syncRepo(alice.did, { head, ...options });

	assert(result.type === 'snapshot');
	expect(Object.fromEntries(result.records.map((record) => [record.rkey, record.value]))).toEqual(
		alice.records,
	);
	expect(alice.calls.at(-1)).toBe('getRepo');
};

describe('falling back to a snapshot', () => {
	// where possible these add up to the right digest, so that nothing but the check in question catches them
	it.each<{ name: string; records?: FakeWriter['records']; ops: FakeOp[] }>([
		{ name: 'operations are missing', ops: [] },
		{ name: 'a value is missing', ops: [{ ...op('b', null, WORLD), value: undefined }] },
		{ name: 'a value does not match its CID', ops: [{ ...op('b', null, WORLD), value: UPDATED }] },
		{
			name: 'an operation does not follow from the previous one',
			ops: [op('b', null, WORLD), op('b', UPDATED, UPDATED, REV_3)],
		},
		{
			name: 'operations are out of order',
			records: { a: HELLO, b: WORLD, c: UPDATED },
			ops: [op('b', null, WORLD, REV_3), op('c', null, UPDATED, REV_2)],
		},
		{ name: 'an operation is newer than the commit', ops: [op('b', null, WORLD, REVS[3])] },
	])('happens when $name', async ({ records = { a: HELLO, b: WORLD }, ops }) => {
		setRepo(REV_3, records, ops);
		await expectSnapshot();
	});

	it('happens when an operation is older than the head', async () => {
		setRepo(REV_3, { a: HELLO, b: WORLD }, [op('b', null, WORLD, REV_1)]);
		await expectSnapshot({ head: await alice.headOf(REV_2, { a: HELLO }) });
	});

	it('happens when local records have drifted', async () => {
		setRepo(REV_2, { a: UPDATED }, [op('a', HELLO, UPDATED)]);
		await expectSnapshot({ lookup: () => cidOf(WORLD) });
	});

	it('happens when a cursor repeats', async () => {
		setRepo(REV_3, { a: HELLO, b: WORLD, c: UPDATED }, (cursor) => {
			return {
				ops: [cursor === null ? op('b', null, WORLD) : op('c', null, UPDATED, REV_3)],
				cursor: 'stuck',
			};
		});

		await expectSnapshot();
		expect(alice.calls).toEqual(['listRepoOps', 'listRepoOps', 'getRepo']);
	});

	it.each([
		['InvalidCursor', 400],
		['RevNotFound', 400],
		['full_repo_recovery_required', 409],
	])('happens on %s', async (error, status) => {
		alice.intercept = (method) => (method === 'listRepoOps' ? xrpcError(error, status) : undefined);
		await expectSnapshot();
	});

	it('happens on a bad MAC, but not if the snapshot has one too', async () => {
		alice.corruptMac.add('listRepoOps');
		await expectSnapshot();

		alice.corruptMac.add('getRepo');
		await expect(space.reader.syncRepo(alice.did, { head })).rejects.toThrow(SpaceMacError);
	});
});

describe('rejections', () => {
	it.each([
		['operations', undefined],
		['a snapshot', (method: string) => (method === 'listRepoOps' ? xrpcError('InvalidCursor') : undefined)],
	])('happen when %s show the repository was rolled back', async (_name, intercept) => {
		alice.intercept = intercept;
		const newer = await alice.headOf(REV_2, { a: HELLO });

		await expect(space.reader.syncRepo(alice.did, { head: newer })).rejects.toThrow(
			SpaceRepoVerificationError,
		);
	});

	it.each([
		['with', true],
		['without', false],
	])('only treat a missing repository as empty, %s a head', async (_name, withHead) => {
		const options = withHead ? { head } : undefined;

		alice.intercept = () => xrpcError('RepoNotFound');
		await expect(space.reader.syncRepo(alice.did, options)).resolves.toEqual({ type: 'empty' });

		for (const error of ['SpaceNotFound', 'RepoTakendown']) {
			alice.intercept = () => xrpcError(error);
			await expect(space.reader.syncRepo(alice.did, options)).rejects.toThrow(SpaceRepoUnavailableError);
		}
	});
});
