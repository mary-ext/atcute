import { describe, expect, it } from 'vitest';

import { FailedDocumentResolutionError } from '../errors.ts';

import { PlcDidDocumentResolver } from './methods/plc.ts';
import { AtprotoWebDidDocumentResolver, WebDidDocumentResolver } from './methods/web.ts';
import { XrpcDidDocumentResolver } from './methods/xrpc.ts';

describe('document id', () => {
	const document = { id: 'did:web:other.example' };

	const fetchDocument = async () => Response.json(document);
	const fetchXrpc = async () => Response.json({ didDoc: document });

	it.each([
		[
			'PlcDidDocumentResolver',
			() => new PlcDidDocumentResolver({ fetch: fetchDocument }).resolve('did:plc:ia76kvnndjutgedggx2ibrem'),
		],
		[
			'WebDidDocumentResolver',
			() => new WebDidDocumentResolver({ fetch: fetchDocument }).resolve('did:web:zio.sh'),
		],
		[
			'AtprotoWebDidDocumentResolver',
			() => new AtprotoWebDidDocumentResolver({ fetch: fetchDocument }).resolve('did:web:zio.sh'),
		],
		[
			'XrpcDidDocumentResolver',
			() =>
				new XrpcDidDocumentResolver({ serviceUrl: 'https://pds.example', fetch: fetchXrpc }).resolve(
					'did:web:zio.sh',
				),
		],
	])('%s rejects documents for another DID', async (_name, resolve) => {
		const error = await resolve().catch((err: unknown) => err);

		expect(error).toBeInstanceOf(FailedDocumentResolutionError);
		expect(error).toHaveProperty('cause.message', 'did document id mismatch; got=did:web:other.example');
	});
});
