import type { DidDocument } from '@atcute/identity';

import { getSigningKeyType } from './keys.ts';
import { extractOperationData } from './operations.ts';
import type * as t from './types.ts';

const DID_KEY_PREFIX = 'did:key:';

/**
 * returns the state an operation leaves its identity in
 *
 * @param did identity the operation belongs to
 * @param op operation to read from
 * @returns identity state, or null if the operation is a tombstone
 */
export const toDocumentData = (
	did: t.DidPlcString,
	op: t.CompatibleOperationOrTombstone,
): t.DocumentData | null => {
	if (op.type === 'plc_tombstone') {
		return null;
	}

	return { did, ...extractOperationData(op) };
};

/**
 * formats an identity into a DID document, the same way plc.directory does
 *
 * @param data identity state
 * @returns DID document
 */
export const formatDidDocument = (data: t.DocumentData): DidDocument => {
	const context = new Set(['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1']);

	const verificationMethod = Object.entries(data.verificationMethods).map(([id, key]) => {
		const keyContext = getKeyContext(key);
		if (keyContext !== undefined) {
			context.add(keyContext);
		}

		return {
			id: `${data.did}#${id}`,
			type: 'Multikey',
			controller: data.did,
			publicKeyMultibase: key.slice(DID_KEY_PREFIX.length),
		};
	});

	return {
		'@context': [...context],
		id: data.did,
		alsoKnownAs: [...data.alsoKnownAs],
		verificationMethod,
		service: Object.entries(data.services).map(([id, service]) => ({
			id: `#${id}`,
			type: service.type,
			serviceEndpoint: service.endpoint,
		})),
	};
};

const getKeyContext = (key: t.DidKeyString): string | undefined => {
	switch (getSigningKeyType(key)) {
		case 'p256': {
			return 'https://w3id.org/security/suites/ecdsa-2019/v1';
		}
		case 'secp256k1': {
			return 'https://w3id.org/security/suites/secp256k1-2019/v1';
		}
		case undefined: {
			// verification methods can be of any key type
			return undefined;
		}
	}
};
