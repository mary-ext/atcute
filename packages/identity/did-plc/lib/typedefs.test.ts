import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { getAuditLog } from './_test-util/audit-logs.ts';
import * as defs from './typedefs.ts';

const { operation } = getAuditLog('log_bskyapp').at(-1)!;

describe('operation', () => {
	it('keeps map keys that collide with object properties', () => {
		const json = JSON.stringify({ ...operation, verificationMethods: {} }).replace(
			'"verificationMethods":{}',
			'"verificationMethods":{"constructor":"did:key:zabc","__proto__":"did:key:zdef"}',
		);

		const parsed = v.parse(defs.operation, JSON.parse(json));

		// dropping them would change the hash
		expect(Object.keys(parsed.verificationMethods)).toEqual(['constructor', '__proto__']);
	});

	it.each(['verificationMethods', 'services'])('rejects %s that is not a map', (field) => {
		for (const value of [[], null, 'a', { a: 'b' }]) {
			expect(v.is(defs.operation, { ...operation, [field]: value })).toBe(false);
		}
	});
});

describe('entries', () => {
	const entry = getAuditLog('log_bskyapp')[0]!;

	it.each<[name: string, schema: v.GenericSchema, input: unknown]>([
		[
			'rotation keys that cannot sign',
			defs.operation,
			{ ...operation, rotationKeys: ['did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'] },
		],
		['an invalid cid', defs.auditEntry, { ...entry, cid: 'a' }],
		['an invalid timestamp', defs.auditEntry, { ...entry, createdAt: 'yesterday' }],
		['a missing nullified flag', defs.auditEntry, { ...entry, nullified: undefined }],
		['a fractional seq', defs.sequencedEntry, { ...entry, type: 'sequenced_op', seq: 1.5 }],
		['an empty audit log', defs.auditLog, []],
		['an empty operation log', defs.operationLog, []],
	])('rejects %s', (_name, schema, input) => {
		expect(v.is(schema, input)).toBe(false);
	});
});
