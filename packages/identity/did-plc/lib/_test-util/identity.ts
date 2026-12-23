import { Secp256k1PrivateKeyExportable } from '@atcute/crypto';

import { buildGenesisOperation, deriveDid, getOperationCid, signOperation } from '../operations.ts';
import type * as t from '../types.ts';

/** valid DID which no test identity has */
export const OTHER_DID: t.DidPlcString = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';

/**
 * creates an identity with three rotation keys, whose genesis operation is signed with the lowest
 *
 * @param getData returns identity fields to set, given the rotation keys
 * @returns the identity, along with its keys in order of priority
 */
export const createIdentity = async (
	getData?: (rotationKeys: t.DidKeyString[]) => Partial<t.OperationData>,
) => {
	const [high, middle, low] = await Promise.all([
		Secp256k1PrivateKeyExportable.createKeypair(),
		Secp256k1PrivateKeyExportable.createKeypair(),
		Secp256k1PrivateKeyExportable.createKeypair(),
	]);
	const rotationKeys = await Promise.all([high, middle, low].map((key) => key.exportPublicKey('did')));

	const genesis = await signOperation(
		buildGenesisOperation({
			rotationKeys,
			verificationMethods: {},
			alsoKnownAs: [],
			services: {},
			...getData?.(rotationKeys),
		}),
		low,
	);

	return { did: deriveDid(genesis), genesis, rotationKeys, high, middle, low };
};

/**
 * creates an audit log entry for an operation
 *
 * @param did identity the operation belongs to
 * @param operation operation to list
 * @param createdAt when the operation was accepted
 * @returns audit log entry
 */
export const toAuditEntry = (
	did: t.DidPlcString,
	operation: t.CompatibleOperationOrTombstone,
	createdAt: string,
): t.AuditEntry => {
	return { did, operation, cid: getOperationCid(operation), nullified: false, createdAt };
};
