import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { didDocument } from './typedefs.ts';

const issuePaths = (input: unknown): string[] => {
	const result = v.safeParse(didDocument, input);
	return (result.issues ?? []).map((issue) => v.getDotPath(issue) ?? '');
};

describe('didDocument', () => {
	const DID = 'did:web:example.com';
	const PUBLIC_KEY = 'zQ3shYRepkfnXhDjKBmvBVNtu2tswxPjjTDgKWTUcuFdt7xtH';

	const SIGNING_KEY = {
		id: `${DID}#atproto`,
		type: 'Multikey',
		controller: DID,
		publicKeyMultibase: PUBLIC_KEY,
	};
	const PDS = {
		id: '#atproto_pds',
		type: 'AtprotoPersonalDataServer',
		serviceEndpoint: 'https://pds.example',
	};

	it.each<[name: string, document: Record<string, unknown>]>([
		['only an id', {}],
		[
			'the fields used by atproto',
			{
				'@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
				alsoKnownAs: [
					'at://example.com',
					'did:plc:kv7sv4lynbv5s6gdhn5r5vcw',
					'web+ap://fedia.social/@example',
					'https://t.me/example',
				],
				verificationMethod: [SIGNING_KEY],
				service: [PDS],
			},
		],
		[
			'relative and absolute ids',
			{ service: [PDS, { ...PDS, id: `${DID}#other` }], verificationMethod: [{ ...SIGNING_KEY, id: '#a' }] },
		],
		[
			'every form of service type and endpoint',
			{
				service: [
					{ ...PDS, type: ['A', 'B'] },
					{ ...PDS, id: '#map', serviceEndpoint: { main: 'https://a.example' } },
					{ ...PDS, id: '#list', serviceEndpoint: ['https://a.example', { main: 'https://b.example' }] },
				],
			},
		],
		[
			'keys of an unknown type',
			{
				verificationMethod: [
					{ id: '#jwk', type: 'JsonWebKey', controller: DID, publicKeyJwk: { kty: 'EC' } },
				],
			},
		],
		[
			'controllers and authentication methods',
			{ controller: [DID, 'did:web:other.example'], authentication: ['#atproto', SIGNING_KEY] },
		],
		['a single context', { '@context': 'https://www.w3.org/ns/did/v1' }],
		['unknown fields', { hello: 'world' }],
	])('accepts a document with %s', (_name, fields) => {
		const document = { id: DID, ...fields };

		expect(v.parse(didDocument, document)).toEqual(document);
	});

	it.each<[name: string, fields: Record<string, unknown>, path: string]>([
		['an invalid id', { id: 'example.com' }, 'id'],
		['a context that is not a URL', { '@context': 'context' }, '@context'],
		['a list of contexts that are not URLs', { '@context': ['context'] }, '@context.0'],
		['an alias that is not a URL', { alsoKnownAs: ['example.com'] }, 'alsoKnownAs.0'],
		['repeated aliases', { alsoKnownAs: ['at://a.example', 'at://a.example'] }, 'alsoKnownAs'],
		['repeated key ids', { verificationMethod: [SIGNING_KEY, SIGNING_KEY] }, 'verificationMethod'],
		['repeated service ids', { service: [PDS, PDS] }, ''],
		[
			'the same service id in relative and absolute form',
			{ service: [PDS, { ...PDS, id: `${DID}#atproto_pds` }] },
			'',
		],
		['a service id without a fragment name', { service: [{ ...PDS, id: '#' }] }, 'service.0.id'],
		[
			'a service endpoint that is not a URL',
			{ service: [{ ...PDS, serviceEndpoint: 'pds.example' }] },
			'service.0.serviceEndpoint',
		],
		[
			'a key which is not base58',
			{ verificationMethod: [{ ...SIGNING_KEY, publicKeyMultibase: 'z0OIl' }] },
			'verificationMethod.0.publicKeyMultibase',
		],
		...['Multikey', 'EcdsaSecp256k1VerificationKey2019', 'EcdsaSecp256r1VerificationKey2019'].map(
			(type): [string, Record<string, unknown>, string] => [
				`a ${type} without its key`,
				{ verificationMethod: [{ id: '#atproto', type, controller: DID }] },
				'verificationMethod.0.publicKeyMultibase',
			],
		),
	])('rejects a document with %s', (_name, fields, path) => {
		expect(issuePaths({ id: DID, ...fields })).toEqual([path]);
	});
});
