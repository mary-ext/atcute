import { describe } from 'vitest';

import { testDocumentResolver } from '../../_test-util/document-resolver.ts';

import { XrpcDidDocumentResolver } from './xrpc.ts';

describe('XrpcDidDocumentResolver', () => {
	testDocumentResolver({
		create: (options) => new XrpcDidDocumentResolver({ serviceUrl: 'https://pds.example', ...options }),
		did: 'did:plc:ia76kvnndjutgedggx2ibrem',
		url: 'https://pds.example/xrpc/com.atproto.identity.resolveDid?did=did%3Aplc%3Aia76kvnndjutgedggx2ibrem',
		accept: 'application/json',
		mediaTypes: [],
		toBody: (didDoc) => ({ didDoc }),
	});
});
