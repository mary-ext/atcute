import * as CBOR from '@atcute/cbor';
import { isKeyDid } from '@atcute/identity';

import { type OperationConstraintCode, OperationConstraintError } from './errors.ts';
import { getSigningKeyType } from './keys.ts';
import { normalizeOperation } from './operations.ts';
import type * as t from './types.ts';

// limits enforced by plc.directory
const MAX_OP_BYTES = 4000;
const MAX_AKA_ENTRIES = 10;
const MAX_AKA_LENGTH = 258; // max handle length (253) plus at:// prefix (5)
const MAX_ROTATION_ENTRIES = 10;
const MAX_SERVICE_ENTRIES = 10;
const MAX_SERVICE_TYPE_LENGTH = 256;
const MAX_SERVICE_ENDPOINT_LENGTH = 512;
const MAX_VERIFICATION_METHOD_ENTRIES = 10;
const MAX_ID_LENGTH = 32;
const MAX_DID_KEY_LENGTH = 256; // k256 = 57, BLS12-381 = 143

// the spec is stricter than plc.directory here
const MAX_SPEC_ROTATION_ENTRIES = 5;

/** stands in for the signature, as it can be missing. 64 bytes are always 86 characters */
const PLACEHOLDER_SIG = 'A'.repeat(86);

const OPERATION_FIELDS = [
	'type',
	'prev',
	'rotationKeys',
	'verificationMethods',
	'alsoKnownAs',
	'services',
	'sig',
];
const TOMBSTONE_FIELDS = ['type', 'prev', 'sig'];
const SERVICE_FIELDS = ['type', 'endpoint'];

/**
 * checks whether an operation is something that a directory accepts. operations from an existing log can
 * break these constraints and still be valid, don't use this on them.
 *
 * the spec limits an identity to 5 distinct rotation keys, but plc.directory has accepted more. identities
 * already past that can still be updated if `base` is provided and their rotation keys are left as they are.
 *
 * this doesn't check whether the operation is properly signed or follows another, see `verifyOperation`.
 *
 * @param op operation to check
 * @param base operation it follows, if there is one
 * @throws {OperationConstraintError} if the operation wouldn't be accepted
 */
export const assertValidOperation = (
	op: t.OperationOrTombstone | t.UnsignedOperationOrTombstone,
	base?: t.CompatibleOperation,
): void => {
	switch (op.type) {
		case 'plc_tombstone': {
			assertFields('invalid_operation', op, TOMBSTONE_FIELDS);
			assertSize(op);
			break;
		}
		case 'plc_operation': {
			assertFields('invalid_operation', op, OPERATION_FIELDS);
			assertSize(op);

			assertAliases(op.alsoKnownAs);
			assertRotationKeys(op.rotationKeys, base);
			assertServices(op.services);
			assertVerificationMethods(op.verificationMethods);
			break;
		}
		default: {
			assert(false, 'invalid_operation', `unsupported operation type`);
		}
	}
};

const assertSize = (op: t.OperationOrTombstone | t.UnsignedOperationOrTombstone): void => {
	const size = CBOR.encode({ ...op, sig: PLACEHOLDER_SIG }).length;

	assert(size <= MAX_OP_BYTES, 'operation_too_large', `operation too large (max ${MAX_OP_BYTES} bytes)`);
};

const assertAliases = (aliases: string[]): void => {
	const code = 'invalid_alias';

	assert(aliases.length <= MAX_AKA_ENTRIES, code, `too many alsoKnownAs entries (max ${MAX_AKA_ENTRIES})`);
	assertUnique(code, 'alsoKnownAs entry', aliases);

	for (const alias of aliases) {
		assert(
			alias.length <= MAX_AKA_LENGTH,
			code,
			`alsoKnownAs entry too long (max ${MAX_AKA_LENGTH}): ${alias}`,
		);
	}
};

const assertRotationKeys = (keys: t.DidKeyString[], base: t.CompatibleOperation | undefined): void => {
	const code = 'invalid_rotation_key';

	for (const key of keys) {
		assert(getSigningKeyType(key) !== undefined, code, `invalid rotation key: ${key}`);
	}

	if (base !== undefined && isSameList(keys, normalizeOperation(base).rotationKeys)) {
		assert(keys.length <= MAX_ROTATION_ENTRIES, code, `too many rotation keys (max ${MAX_ROTATION_ENTRIES})`);
		return;
	}

	assert(keys.length > 0, code, `missing rotation keys`);
	assert(
		keys.length <= MAX_SPEC_ROTATION_ENTRIES,
		code,
		`too many rotation keys (max ${MAX_SPEC_ROTATION_ENTRIES})`,
	);
	assertUnique(code, 'rotation key', keys);
};

const assertServices = (services: Record<string, t.Service>): void => {
	const code = 'invalid_service';
	const entries = Object.entries(services);

	assert(
		entries.length <= MAX_SERVICE_ENTRIES,
		code,
		`too many service entries (max ${MAX_SERVICE_ENTRIES})`,
	);

	for (const [id, service] of entries) {
		assertFields(code, service, SERVICE_FIELDS);

		assert(id.length <= MAX_ID_LENGTH, code, `service id too long (max ${MAX_ID_LENGTH}): ${id}`);
		assert(
			service.type.length <= MAX_SERVICE_TYPE_LENGTH,
			code,
			`service type too long (max ${MAX_SERVICE_TYPE_LENGTH})`,
		);
		assert(
			service.endpoint.length <= MAX_SERVICE_ENDPOINT_LENGTH,
			code,
			`service endpoint too long (max ${MAX_SERVICE_ENDPOINT_LENGTH})`,
		);
	}
};

const assertVerificationMethods = (methods: Record<string, t.DidKeyString>): void => {
	const code = 'invalid_verification_method';
	const entries = Object.entries(methods);

	assert(
		entries.length <= MAX_VERIFICATION_METHOD_ENTRIES,
		code,
		`too many verification method entries (max ${MAX_VERIFICATION_METHOD_ENTRIES})`,
	);

	for (const [id, key] of entries) {
		assert(id.length <= MAX_ID_LENGTH, code, `verification method id too long (max ${MAX_ID_LENGTH}): ${id}`);
		assert(
			key.length <= MAX_DID_KEY_LENGTH,
			code,
			`verification method key too long (max ${MAX_DID_KEY_LENGTH}): ${key}`,
		);
		assert(isKeyDid(key), code, `invalid verification method key: ${key}`);
	}
};

function assert(condition: boolean, code: OperationConstraintCode, message: string): asserts condition {
	if (!condition) {
		throw new OperationConstraintError(code, message);
	}
}

const assertFields = (code: OperationConstraintCode, value: object, fields: string[]): void => {
	const unknown = Object.keys(value).find((field) => !fields.includes(field));

	assert(unknown === undefined, code, `unknown field: ${unknown}`);
};

const assertUnique = (code: OperationConstraintCode, name: string, values: string[]): void => {
	const duplicate = values.find((value, idx) => values.indexOf(value) !== idx);

	assert(duplicate === undefined, code, `duplicate ${name}: ${duplicate}`);
};

const isSameList = (a: string[], b: string[]): boolean => {
	return a.length === b.length && a.every((value, idx) => value === b[idx]);
};
