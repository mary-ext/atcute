import type { DidDocument } from '@atcute/identity';

import { describe, expect, it, vi } from 'vitest';

import { UnsupportedDidMethodError } from '../errors.ts';
import type { DidDocumentResolver } from '../types.ts';

import { CompositeDidDocumentResolver } from './composite.ts';

describe('CompositeDidDocumentResolver', () => {
	const plc = vi.fn<DidDocumentResolver['resolve']>(async (): Promise<DidDocument> => ({ id: 'did:plc:a' }));
	const web = vi.fn<DidDocumentResolver['resolve']>(async (): Promise<DidDocument> => ({ id: 'did:web:a' }));
	const resolver = new CompositeDidDocumentResolver({
		methods: { plc: { resolve: plc }, web: { resolve: web } },
	});

	it('resolves using the method of the DID', async () => {
		const options = { noCache: true };

		expect(await resolver.resolve('did:web:zio.sh', options)).toEqual({ id: 'did:web:a' });
		expect(web).toHaveBeenCalledExactlyOnceWith('did:web:zio.sh', options);
		expect(plc).not.toHaveBeenCalled();
	});

	it('rejects methods it has no resolver for', async () => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately mismatched
		const did = 'did:key:zQ3sh' as 'did:web:a';

		await expect(resolver.resolve(did)).rejects.toThrow(UnsupportedDidMethodError);
	});
});
