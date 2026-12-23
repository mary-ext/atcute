import * as CID from '@atcute/cid';
import { isKeyDid, isPlcDid } from '@atcute/identity';

import * as v from 'valibot';

import { getSigningKeyType } from './keys.ts';
import type * as t from './types.ts';

// `v.record` accepts arrays, and drops keys like `constructor` which changes the hash of an operation
const mapOf = <T>(schema: v.GenericSchema<unknown, T>, message: string) => {
	return v.custom<Record<string, T>>((input) => {
		return (
			typeof input === 'object' &&
			input !== null &&
			!Array.isArray(input) &&
			Object.values(input).every((value) => v.is(schema, value))
		);
	}, message);
};

// #region strings
export const didPlcString = v.custom<t.DidPlcString>(isPlcDid, `must be a did:plc`);

/** did:key of any key type */
export const permissiveDidKeyString = v.custom<t.DidKeyString>(isKeyDid, `must be a did:key`);

/** did:key of a type that can sign operations */
export const didKeyString = v.custom<t.DidKeyString>((input) => {
	return isKeyDid(input) && getSigningKeyType(input) !== undefined;
}, `invalid did:key`);

const cidString = v.pipe(
	v.string(),
	v.check((input) => {
		try {
			CID.fromString(input);
			return true;
		} catch {
			return false;
		}
	}, `invalid cid`),
);

const timestampString = v.pipe(
	v.string(),
	v.check((input) => !Number.isNaN(Date.parse(input)), `invalid timestamp`),
);
// #endregion

// #region create
const unsignedLegacyCreateOperationEntries = {
	type: v.literal('create'),
	prev: v.null(),
	signingKey: didKeyString,
	recoveryKey: didKeyString,
	handle: v.string(),
	service: v.string(),
};

export const unsignedLegacyCreateOperation: v.GenericSchema<unknown, t.UnsignedLegacyCreateOperation> =
	v.looseObject(unsignedLegacyCreateOperationEntries);

export const legacyCreateOperation: v.GenericSchema<unknown, t.LegacyCreateOperation> = v.looseObject({
	...unsignedLegacyCreateOperationEntries,
	sig: v.string(),
});
// #endregion

// #region plc_operation
export const service: v.GenericSchema<unknown, t.Service> = v.looseObject({
	type: v.string(),
	endpoint: v.string(),
});

const operationDataEntries = {
	rotationKeys: v.array(didKeyString),
	verificationMethods: mapOf(permissiveDidKeyString, `must be a map of did:key`),
	alsoKnownAs: v.array(v.string()),
	services: mapOf(service, `must be a map of services`),
};

const unsignedOperationEntries = {
	type: v.literal('plc_operation'),
	prev: v.nullable(v.string()),
	...operationDataEntries,
};

export const unsignedOperation: v.GenericSchema<unknown, t.UnsignedOperation> =
	v.looseObject(unsignedOperationEntries);

export const operation: v.GenericSchema<unknown, t.Operation> = v.looseObject({
	...unsignedOperationEntries,
	sig: v.string(),
});
// #endregion

// #region plc_tombstone
const unsignedTombstoneEntries = {
	type: v.literal('plc_tombstone'),
	prev: v.string(),
};

export const unsignedTombstone: v.GenericSchema<unknown, t.UnsignedTombstone> =
	v.looseObject(unsignedTombstoneEntries);

export const tombstone: v.GenericSchema<unknown, t.Tombstone> = v.looseObject({
	...unsignedTombstoneEntries,
	sig: v.string(),
});
// #endregion

// #region any operation
export const compatibleOperation: v.GenericSchema<unknown, t.CompatibleOperation> = v.union([
	operation,
	legacyCreateOperation,
]);

export const compatibleOperationOrTombstone: v.GenericSchema<unknown, t.CompatibleOperationOrTombstone> =
	v.union([operation, legacyCreateOperation, tombstone]);

export const operationOrTombstone: v.GenericSchema<unknown, t.OperationOrTombstone> = v.union([
	operation,
	tombstone,
]);
// #endregion

// #region directory responses
export const documentData: v.GenericSchema<unknown, t.DocumentData> = v.looseObject({
	did: didPlcString,
	...operationDataEntries,
});

const entryEntries = {
	did: didPlcString,
	operation: compatibleOperationOrTombstone,
	cid: cidString,
	createdAt: timestampString,
};

export const auditEntry: v.GenericSchema<unknown, t.AuditEntry> = v.looseObject({
	...entryEntries,
	nullified: v.boolean(),
});

export const sequencedEntry: v.GenericSchema<unknown, t.SequencedEntry> = v.looseObject({
	...entryEntries,
	type: v.literal('sequenced_op'),
	seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export const operationLog: v.GenericSchema<unknown, t.CompatibleOperationOrTombstone[]> = v.pipe(
	v.array(compatibleOperationOrTombstone),
	v.minLength(1),
);

export const auditLog: v.GenericSchema<unknown, t.AuditEntry[]> = v.pipe(v.array(auditEntry), v.minLength(1));

export const health: v.GenericSchema<unknown, t.PlcHealth> = v.looseObject({
	version: v.string(),
});
// #endregion
