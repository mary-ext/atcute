import { assert, describe, expect, it } from 'vitest';

import { VALID_LOGS, getAuditLog } from './_test-util/audit-logs.ts';
import { diffOperationData } from './diff.ts';
import { extractOperationData } from './operations.ts';
import type * as t from './types.ts';

const DATA: t.OperationData = {
	rotationKeys: ['did:key:high', 'did:key:low'],
	verificationMethods: { atproto: 'did:key:signing' },
	alsoKnownAs: ['at://alice.test', 'https://alice.example'],
	services: { atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' } },
};

const diff = (prev: Partial<t.OperationData>, next: Partial<t.OperationData>) => {
	return diffOperationData({ ...DATA, ...prev }, { ...DATA, ...next });
};

describe('diffOperationData()', () => {
	it('returns nothing for equal data', () => {
		expect(diffOperationData(DATA, structuredClone(DATA))).toEqual([]);
	});

	it('groups changes by field', () => {
		const changes = diffOperationData(DATA, {
			rotationKeys: [],
			verificationMethods: {},
			alsoKnownAs: [],
			services: {},
		});

		expect(changes.map(({ field, type }) => [field, type])).toEqual([
			['rotationKeys', 'removed'],
			['rotationKeys', 'removed'],
			['verificationMethods', 'removed'],
			['alsoKnownAs', 'removed'],
			['alsoKnownAs', 'removed'],
			['services', 'removed'],
		]);
	});

	it.each(VALID_LOGS)('finds changes in %s only where the data differs', (name) => {
		const operations = new Map(getAuditLog(name).map(({ cid, operation }) => [cid, operation]));

		for (const operation of operations.values()) {
			if (operation.type === 'plc_tombstone' || operation.prev === null) {
				continue;
			}

			const base = operations.get(operation.prev);
			assert(base !== undefined && base.type !== 'plc_tombstone');

			const prev = extractOperationData(base);
			const next = extractOperationData(operation);

			const fields = new Set(diffOperationData(prev, next).map(({ field }) => field));
			for (const field of ['rotationKeys', 'verificationMethods', 'alsoKnownAs', 'services'] as const) {
				let isSame = true;
				try {
					expect(next[field]).toEqual(prev[field]);
				} catch {
					isSame = false;
				}

				expect(fields.has(field)).toBe(!isSame);
			}
		}
	});

	describe('rotation keys', () => {
		it('lists added and removed keys', () => {
			expect(diff({}, { rotationKeys: ['did:key:new', 'did:key:low'] })).toEqual([
				{ field: 'rotationKeys', type: 'removed', prev: 'did:key:high', next: null },
				{ field: 'rotationKeys', type: 'added', prev: null, next: 'did:key:new' },
			]);
		});

		it('lists a change in priority', () => {
			const prev = DATA.rotationKeys;
			const next = prev.toReversed();

			expect(diff({}, { rotationKeys: next })).toEqual([
				{ field: 'rotationKeys', type: 'reordered', prev, next },
			]);
		});

		it('lists a change in priority alongside added keys', () => {
			const changes = diff({}, { rotationKeys: ['did:key:low', 'did:key:new', 'did:key:high'] });

			expect(changes.map(({ type }) => type)).toEqual(['added', 'reordered']);
		});

		it('does not count keys shifted by others as reordered', () => {
			const changes = diff({}, { rotationKeys: ['did:key:new', ...DATA.rotationKeys] });

			expect(changes.map(({ type }) => type)).toEqual(['added']);
		});

		it('ignores repeated keys', () => {
			// legacy operations can have the same signing and recovery key
			expect(diff({ rotationKeys: ['did:key:a', 'did:key:a'] }, { rotationKeys: ['did:key:a'] })).toEqual([]);
		});
	});

	describe('aliases', () => {
		it('lists a new handle as an update', () => {
			expect(diff({}, { alsoKnownAs: ['at://bob.test', 'https://alice.example'] })).toEqual([
				{ field: 'alsoKnownAs', type: 'updated', prev: 'at://alice.test', next: 'at://bob.test' },
			]);
		});

		it('lists other aliases as removed and added', () => {
			expect(diff({}, { alsoKnownAs: ['at://bob.test', 'https://bob.example'] })).toEqual([
				{ field: 'alsoKnownAs', type: 'updated', prev: 'at://alice.test', next: 'at://bob.test' },
				{ field: 'alsoKnownAs', type: 'removed', prev: 'https://alice.example', next: null },
				{ field: 'alsoKnownAs', type: 'added', prev: null, next: 'https://bob.example' },
			]);
		});

		it('does not list a handle put before the current one as an update', () => {
			expect(diff({}, { alsoKnownAs: ['at://bob.test', ...DATA.alsoKnownAs] })).toEqual([
				{ field: 'alsoKnownAs', type: 'added', prev: null, next: 'at://bob.test' },
			]);
		});

		it('does not list falling back to another handle as an update', () => {
			expect(
				diff({ alsoKnownAs: ['at://alice.test', 'at://bob.test'] }, { alsoKnownAs: ['at://bob.test'] }),
			).toEqual([{ field: 'alsoKnownAs', type: 'removed', prev: 'at://alice.test', next: null }]);
		});

		it('lists swapped handles as reordered', () => {
			const prev = ['at://alice.test', 'at://bob.test'];
			const next = ['at://bob.test', 'at://alice.test'];

			expect(diff({ alsoKnownAs: prev }, { alsoKnownAs: next })).toEqual([
				{ field: 'alsoKnownAs', type: 'reordered', prev, next },
			]);
		});

		it('lists the first handle as added', () => {
			expect(diff({ alsoKnownAs: [] }, { alsoKnownAs: ['at://alice.test'] })).toEqual([
				{ field: 'alsoKnownAs', type: 'added', prev: null, next: 'at://alice.test' },
			]);
		});
	});

	describe('verification methods', () => {
		it('lists changes by ID', () => {
			expect(
				diff(
					{ verificationMethods: { atproto: 'did:key:a', old: 'did:key:old', same: 'did:key:same' } },
					{ verificationMethods: { same: 'did:key:same', new: 'did:key:new', atproto: 'did:key:b' } },
				),
			).toEqual([
				{
					field: 'verificationMethods',
					id: 'atproto',
					type: 'updated',
					prev: 'did:key:a',
					next: 'did:key:b',
				},
				{ field: 'verificationMethods', id: 'old', type: 'removed', prev: 'did:key:old', next: null },
				{ field: 'verificationMethods', id: 'new', type: 'added', prev: null, next: 'did:key:new' },
			]);
		});

		it('supports IDs that objects inherit', () => {
			const methods = Object.fromEntries<t.DidKeyString>([['constructor', 'did:key:a']]);

			expect(diff({ verificationMethods: {} }, { verificationMethods: methods })).toEqual([
				{ field: 'verificationMethods', id: 'constructor', type: 'added', prev: null, next: 'did:key:a' },
			]);
			expect(diff({ verificationMethods: methods }, { verificationMethods: {} })).toEqual([
				{ field: 'verificationMethods', id: 'constructor', type: 'removed', prev: 'did:key:a', next: null },
			]);
		});
	});

	describe('services', () => {
		it.each([
			{ type: 'AtprotoPersonalDataServer', endpoint: 'https://new.example' },
			{ type: 'Other', endpoint: 'https://pds.example' },
		])('lists a change to $type at $endpoint', (next) => {
			expect(diff({}, { services: { atproto_pds: next } })).toEqual([
				{
					field: 'services',
					id: 'atproto_pds',
					type: 'updated',
					prev: DATA.services.atproto_pds,
					next,
				},
			]);
		});
	});
});
