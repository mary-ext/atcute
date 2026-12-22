import type { Tid } from '@atcute/lexicons/syntax';
import { SPACE_REMOVAL_RETENTION_MS } from '@atcute/space/checkpoint';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SPACE, xrpcError } from './_test-util/authority.ts';
import { type FakeSpace, REVS, createSpace } from './_test-util/space.ts';
import {
	FailedSpaceCredentialResolutionError,
	SpaceDelegationError,
	SpaceDeletedError,
	SpaceSuspendedError,
	SpaceTokenRejectedError,
} from './errors.ts';

const NOW = new Date('2026-12-04T00:00:00Z').getTime();

let space: FakeSpace;

const isOld = (url: string) => new URL(url).origin === 'https://old.example';

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'], now: NOW });
	space = await createSpace();
});

afterEach(() => {
	vi.useRealTimers();
});

/** responds with these updates to one writer, a page for each */
const respondWith = (updates: { removed: boolean; spaceRev: Tid }[], cursor: (page: number) => unknown) => {
	let page = 0;
	space.interceptList = () => {
		const { removed, spaceRev } = updates[Math.min(page, updates.length - 1)]!;
		const update = removed
			? { $type: 'com.atproto.space.defs#repoRemoved' }
			: {
					$type: 'com.atproto.space.defs#repoWrite',
					repoRev: REVS[0],
					data: { $bytes: Buffer.alloc(32).toString('base64') },
				};

		return Response.json({
			repos: [{ ...update, repo: 'did:example:alice', spaceRev }],
			cursor: cursor(page++),
		});
	};
};

describe('getWriterSet()', () => {
	it('collects every page', async () => {
		const alice = await space.addWriter('alice', { spaceRev: REVS[0] });
		const bob = await space.addWriter('bob', { spaceRev: REVS[1], removed: true });

		const set = await space.reader.getWriterSet();

		expect(space.listCursors).toEqual([null, REVS[1]]);
		expect(set).toEqual({
			complete: true,
			writers: [expect.objectContaining({ repo: alice.did, repoRev: REVS[0], spaceRev: REVS[0] })],
			removed: [{ repo: bob.did, spaceRev: REVS[1] }],
			checkpoint: { spaceRev: REVS[1], seenAt: NOW },
		});
	});

	it.each([
		{ name: 'leaves', removals: [false, true], revs: [REVS[0], REVS[1]], active: false },
		{ name: 'comes back', removals: [true, false], revs: [REVS[0], REVS[1]], active: true },
		{
			name: 'has outdated entries later on',
			removals: [false, true],
			revs: [REVS[1], REVS[0]],
			active: true,
		},
	])('goes by the latest entry when a writer $name', async ({ removals, revs, active }) => {
		respondWith(
			removals.map((removed, index) => ({ removed, spaceRev: revs[index]! })),
			(page) => (page === 0 ? 'next' : undefined),
		);

		const { writers, removed } = await space.reader.getWriterSet();
		expect(writers).toHaveLength(active ? 1 : 0);
		expect(removed).toHaveLength(active ? 0 : 1);
	});

	it.each([
		['a repeating cursor', 'stuck', 2],
		['a null cursor', null, 1],
	])('stops at %s', async (_name, cursor, requests) => {
		respondWith([{ removed: false, spaceRev: REVS[0] }], () => cursor);

		const set = await space.reader.getWriterSet();
		expect(set.writers).toHaveLength(1);
		expect(space.listCursors).toHaveLength(requests);
	});

	describe('with a checkpoint', () => {
		beforeEach(async () => {
			await space.addWriter('alice', { spaceRev: REVS[0] });
			await space.addWriter('bob', { spaceRev: REVS[1] });
		});

		it.each([
			{ name: 'updates since then', since: REVS[0], writers: ['did:example:bob'] },
			{ name: 'nothing if there are none', since: REVS[1], writers: [] },
		])('gives $name', async ({ since, writers }) => {
			const set = await space.reader.getWriterSet({ checkpoint: { spaceRev: since, seenAt: NOW - 60_000 } });

			expect(space.listCursors[0]).toBe(since);
			expect(set.complete).toBe(false);
			expect(set.writers.map(({ repo }) => repo)).toEqual(writers);
			expect(set.checkpoint).toEqual({ spaceRev: REVS[1], seenAt: NOW });
		});

		it.each([
			['the time removals are kept for', SPACE_REMOVAL_RETENTION_MS + 1, undefined],
			['a custom window', 5_001, 5_000],
		])('starts over past %s', async (_name, age, retentionWindow) => {
			const checkpoint = { spaceRev: REVS[2], seenAt: NOW - age };
			const set = await space.reader.getWriterSet({ checkpoint, retentionWindow });

			expect(space.listCursors[0]).toBe(null);
			expect(set.complete).toBe(true);
			// the entry behind the latest revision may have been cleaned up since
			expect(set.checkpoint).toEqual({ spaceRev: REVS[2], seenAt: NOW });
		});
	});
});

describe('listWriters()', () => {
	beforeEach(async () => {
		await space.addWriter('alice');
		await space.reader.authorize();
	});

	it.each([
		['RepoTakendown', 'takendown'],
		['RepoDeactivated', 'deactivated'],
		['RepoSuspended', 'suspended'],
	])('reports an authority responding with %s', async (error, reason) => {
		space.interceptList = () => xrpcError(error);
		const result = space.reader.listWriters();

		await expect(result).rejects.toThrow(SpaceSuspendedError);
		await expect(result).rejects.toMatchObject({ space: SPACE, reason });
	});

	it('follows an authority which has moved', async () => {
		space.authorityPds = (noCache) => (noCache ? 'https://new.example' : 'https://old.example');
		space.interceptList = ({ url }) => (isOld(url) ? xrpcError('RepoDeactivated') : undefined);
		space.authority.intercept = () => {
			return isOld(space.authority.calls.at(-1)!.origin) ? xrpcError('RepoDeactivated') : undefined;
		};

		await expect(space.reader.listWriters()).resolves.toMatchObject({ repos: [{ type: 'repo_write' }] });
	});

	it('tells a deleted space from a missing one', async () => {
		// the host no longer knows about the space, only authorizing tells why
		space.interceptList = () => xrpcError('SpaceNotFound');
		space.authority.intercept = () => xrpcError('SpaceDeleted');

		await expect(space.reader.listWriters()).rejects.toThrow(SpaceDeletedError);
	});
});

describe('checkStatus()', () => {
	it('asks the authority even with a cached credential', async () => {
		const cached = await space.reader.authorize();
		const status = await space.reader.checkStatus();

		expect(status).toEqual({ type: 'available', credential: expect.objectContaining({ space: SPACE }) });
		expect(status).not.toHaveProperty('credential', cached);
		expect(space.authority.calls).toHaveLength(2);
	});

	// every error is covered along with authorizeSpaceSync()
	it.each([
		['SpaceDeleted', { type: 'deleted' }],
		['AppNotAuthorized', { type: 'denied', reason: 'app_not_authorized' }],
		['RepoTakendown', { type: 'suspended', reason: 'takendown' }],
	])('gives a status for %s', async (error, expected) => {
		space.authority.intercept = () => xrpcError(error);

		await expect(space.reader.checkStatus()).resolves.toEqual(expected);
	});

	it('throws errors which say nothing about the space', async () => {
		space.authority.intercept = () => xrpcError('InvalidDelegationToken');
		await expect(space.reader.checkStatus()).rejects.toThrow(SpaceTokenRejectedError);

		space.authority.intercept = () => Promise.reject(new Error('connection reset'));
		await expect(space.reader.checkStatus()).rejects.toThrow(FailedSpaceCredentialResolutionError);

		const reason = new Error('probe aborted');
		await expect(space.reader.checkStatus({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);

		const { reader } = await createSpace({
			delegationTokenProvider: () => Promise.reject(new Error('session expired')),
		});
		await expect(reader.checkStatus()).rejects.toThrow(SpaceDelegationError);
	});
});
