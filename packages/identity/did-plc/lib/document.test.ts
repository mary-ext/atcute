import { defs } from '@atcute/identity';

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { VALID_LOGS, getAuditLog } from './_test-util/audit-logs.ts';
import { OTHER_DID as DID } from './_test-util/identity.ts';
import { formatDidDocument, toDocumentData } from './document.ts';
import type * as t from './types.ts';

const P256 = 'zDnaejLgw5MHibKZj2168j3zEXbENWqyot4fKvKVmEFvXdi2g';
const SECP256K1 = 'zQ3shhCGUqDKjStzuDxPkTxN6ujddP4RkEKJJouJGRRkaLGbg';
const ED25519 = 'z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';

const createData = (verificationMethods: Record<string, t.DidKeyString>): t.DocumentData => ({
	did: DID,
	rotationKeys: [`did:key:${SECP256K1}`],
	verificationMethods,
	alsoKnownAs: ['at://alice.test'],
	services: { atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' } },
});

describe('toDocumentData()', () => {
	it('returns null for tombstones', () => {
		expect(toDocumentData(DID, { type: 'plc_tombstone', prev: 'a', sig: '' })).toBe(null);
	});
});

describe('formatDidDocument()', () => {
	it('formats a document the way plc.directory does', () => {
		const document = formatDidDocument(
			createData({ atproto: `did:key:${SECP256K1}`, atproto_kem: `did:key:${P256}` }),
		);

		expect(document).toEqual({
			'@context': [
				'https://www.w3.org/ns/did/v1',
				'https://w3id.org/security/multikey/v1',
				'https://w3id.org/security/suites/secp256k1-2019/v1',
				'https://w3id.org/security/suites/ecdsa-2019/v1',
			],
			id: DID,
			alsoKnownAs: ['at://alice.test'],
			verificationMethod: [
				{ id: `${DID}#atproto`, type: 'Multikey', controller: DID, publicKeyMultibase: SECP256K1 },
				{ id: `${DID}#atproto_kem`, type: 'Multikey', controller: DID, publicKeyMultibase: P256 },
			],
			service: [
				{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' },
			],
		});
	});

	it('includes keys of unknown types without a context for them', () => {
		const document = formatDidDocument(createData({ other: `did:key:${ED25519}` }));

		expect(document['@context']).toHaveLength(2);
		expect(document.verificationMethod).toMatchObject([{ publicKeyMultibase: ED25519 }]);
	});

	it.each(VALID_LOGS)('formats valid documents for %s', (name) => {
		for (const { did, operation } of getAuditLog(name)) {
			const data = toDocumentData(did, operation);

			if (data !== null) {
				const document = formatDidDocument(data);
				expect(v.parse(defs.didDocument, document)).toEqual(document);
			}
		}
	});
});
