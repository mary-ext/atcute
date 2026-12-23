import * as CBOR from '@atcute/cbor';

import { describe, expect, it } from 'vitest';

import { getAuditLog } from './_test-util/audit-logs.ts';
import { buildUpdateOperation, extractOperationData } from './operations.ts';
import type * as t from './types.ts';
import { assertValidOperation } from './validate.ts';

const range = (length: number): number[] => Array.from({ length }, (_, index) => index);

// distinct keys, taken from the fixtures
const KEYS = [
	...new Set(
		['log_bskyapp', 'log_legacy_dholms', 'log_bnewbold_robocracy', 'log_nullification_nontrivial']
			.flatMap(getAuditLog)
			.flatMap(({ operation }) => (operation.type === 'plc_tombstone' ? [] : extractOperationData(operation)))
			.flatMap((data) => data.rotationKeys.concat(Object.values(data.verificationMethods))),
	),
];

const DID_KEY = KEYS[0]!;

const didKey = (id: string): t.DidKeyString => `did:key:z${id}`;

const createOp = (overrides: Partial<t.Operation>): t.Operation => ({
	type: 'plc_operation',
	prev: null,
	alsoKnownAs: ['at://alice.test'],
	rotationKeys: [DID_KEY],
	verificationMethods: { atproto: DID_KEY },
	services: { atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' } },
	sig: 'A'.repeat(86),
	...overrides,
});

const services = (count: number) => {
	return Object.fromEntries(
		range(count).map((id) => [`s${id}`, { type: 'T', endpoint: 'https://a.example' }]),
	);
};

const methods = (count: number) => Object.fromEntries(range(count).map((id) => [`m${id}`, DID_KEY]));

describe('assertValidOperation()', () => {
	it.each<[name: string, create: (size: number) => Partial<t.Operation>, max: number, code: string]>([
		['aliases', (size) => ({ alsoKnownAs: range(size).map((id) => `at://${id}.test`) }), 10, 'invalid_alias'],
		['alias length', (size) => ({ alsoKnownAs: ['a'.repeat(size)] }), 258, 'invalid_alias'],
		['rotation keys', (size) => ({ rotationKeys: KEYS.slice(0, size) }), 5, 'invalid_rotation_key'],
		['services', (size) => ({ services: services(size) }), 10, 'invalid_service'],
		[
			'service id length',
			(size) => ({ services: { ['a'.repeat(size)]: { type: '', endpoint: '' } } }),
			32,
			'invalid_service',
		],
		[
			'service type length',
			(size) => ({ services: { a: { type: 'a'.repeat(size), endpoint: '' } } }),
			256,
			'invalid_service',
		],
		[
			'service endpoint length',
			(size) => ({ services: { a: { type: '', endpoint: 'a'.repeat(size) } } }),
			512,
			'invalid_service',
		],
		[
			'verification methods',
			(size) => ({ verificationMethods: methods(size) }),
			10,
			'invalid_verification_method',
		],
		[
			'verification method id length',
			(size) => ({ verificationMethods: { ['a'.repeat(size)]: DID_KEY } }),
			32,
			'invalid_verification_method',
		],
		[
			'verification method key length',
			(size) => ({ verificationMethods: { a: didKey('a'.repeat(size - 'did:key:z'.length)) } }),
			256,
			'invalid_verification_method',
		],
	])('limits %s', (_name, create, max, code) => {
		expect(() => assertValidOperation(createOp(create(max)))).not.toThrow();
		expect(() => assertValidOperation(createOp(create(max + 1)))).toThrow(expect.objectContaining({ code }));
	});

	it('limits the encoded size to 4000 bytes, making room for a missing signature', () => {
		// `prev` has no limit of its own
		const padding = 4000 - CBOR.encode(createOp({ prev: 'a'.repeat(1000) })).length + 1000;
		const tooLarge = expect.objectContaining({ code: 'operation_too_large' });

		for (const omitted of [{}, { sig: undefined }]) {
			const fitting = { ...createOp({ prev: 'a'.repeat(padding) }), ...omitted };
			const exceeding = { ...createOp({ prev: 'a'.repeat(padding + 1) }), ...omitted };

			expect(() => assertValidOperation(fitting)).not.toThrow();
			expect(() => assertValidOperation(exceeding)).toThrow(tooLarge);
		}

		// applies to tombstones as well
		expect(() => assertValidOperation({ type: 'plc_tombstone', prev: 'a'.repeat(4000) })).toThrow(tooLarge);
	});

	it.each<[name: string, overrides: object, code: string]>([
		['no rotation keys', { rotationKeys: [] }, 'invalid_rotation_key'],
		['repeated rotation keys', { rotationKeys: [DID_KEY, DID_KEY] }, 'invalid_rotation_key'],
		['rotation keys that cannot sign', { rotationKeys: [didKey('abc')] }, 'invalid_rotation_key'],
		['repeated aliases', { alsoKnownAs: ['at://alice.test', 'at://alice.test'] }, 'invalid_alias'],
		[
			'a verification method that is not a did:key',
			{ verificationMethods: { atproto: 'did:web:example.com' } },
			'invalid_verification_method',
		],
		['unknown fields', { extra: true }, 'invalid_operation'],
		[
			'unknown service fields',
			{ services: { a: { type: '', endpoint: '', extra: true } } },
			'invalid_service',
		],
		['legacy operations', { type: 'create' }, 'invalid_operation'],
	])('rejects %s', (_name, overrides, code) => {
		expect(() => assertValidOperation(createOp(overrides))).toThrow(
			expect.objectContaining({ name: 'OperationConstraintError', code }),
		);
	});

	it('accepts tombstones', () => {
		expect(() => assertValidOperation({ type: 'plc_tombstone', prev: 'a' })).not.toThrow();
	});

	describe('with rotation keys already past the limit', () => {
		const base = createOp({ rotationKeys: [...KEYS.slice(0, 6), DID_KEY] });

		it('allows leaving them as they are', () => {
			const op = buildUpdateOperation(base, () => ({ alsoKnownAs: [] }));

			expect(() => assertValidOperation(op, base)).not.toThrow();
			expect(() => assertValidOperation(op)).toThrow('too many rotation keys (max 5)');
		});

		it('allows leaving the ones from a legacy operation', () => {
			const legacy: t.LegacyCreateOperation = {
				type: 'create',
				prev: null,
				handle: 'alice.test',
				service: 'https://pds.example',
				signingKey: DID_KEY,
				recoveryKey: DID_KEY,
				sig: '',
			};
			const op = buildUpdateOperation(legacy, () => ({}));

			expect(() => assertValidOperation(op, legacy)).not.toThrow();
			expect(() => assertValidOperation(op)).toThrow('duplicate rotation key');
		});

		it('still limits them to what plc.directory accepts', () => {
			const fitting = createOp({ rotationKeys: KEYS.slice(0, 10) });
			const exceeding = createOp({ rotationKeys: KEYS.slice(0, 11) });

			expect(() => assertValidOperation(fitting, fitting)).not.toThrow();
			expect(() => assertValidOperation(exceeding, exceeding)).toThrow('too many rotation keys (max 10)');
		});

		it.each<[name: string, rotationKeys: t.DidKeyString[], message: string]>([
			['reordering', base.rotationKeys.toReversed(), 'too many rotation keys (max 5)'],
			['not removing enough', base.rotationKeys.slice(1), 'too many rotation keys (max 5)'],
			['keeping duplicates', [DID_KEY, DID_KEY], 'duplicate rotation key'],
		])('rejects %s', (_name, rotationKeys, message) => {
			const op = buildUpdateOperation(base, () => ({ rotationKeys }));

			expect(() => assertValidOperation(op, base)).toThrow(message);
		});
	});
});
