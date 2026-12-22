import { describe, expect, it } from 'vitest';

import {
	type DocumentResolverSuite,
	testDocumentResolver,
	testRedirectRejection,
} from '../../_test-util/document-resolver.ts';
import { UnsupportedDidMethodError } from '../../errors.ts';

import { PlcDidDocumentResolver } from './plc.ts';

describe('PlcDidDocumentResolver', () => {
	const suite: DocumentResolverSuite<'plc'> = {
		create: (options) => new PlcDidDocumentResolver({ apiUrl: 'https://test.plc.directory', ...options }),
		did: 'did:plc:ia76kvnndjutgedggx2ibrem',
		url: 'https://test.plc.directory/did%3Aplc%3Aia76kvnndjutgedggx2ibrem',
		accept: 'application/did+ld+json,application/did+json,application/json',
		// plc.directory and its replicas respond with different types:
		// https://github.com/did-method-plc/go-didplc/tree/main/cmd/plc-replica#did-document-format-differences
		mediaTypes: ['application/did+json', 'application/did+ld+json'],
	};

	testDocumentResolver(suite);
	testRedirectRejection(suite);

	it('rejects other methods', async () => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately mismatched
		const did = 'did:web:zio.sh' as 'did:plc:zio.sh';

		await expect(new PlcDidDocumentResolver().resolve(did)).rejects.toThrow(UnsupportedDidMethodError);
	});
});
