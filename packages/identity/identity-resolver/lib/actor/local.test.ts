import type { DidDocument } from '@atcute/identity';
import type { Did, Handle } from '@atcute/lexicons/syntax';

import { describe, expect, it, vi } from 'vitest';

import type { DidDocumentResolver, HandleResolver } from '../types.ts';

import { LocalActorResolver } from './local.ts';

describe('LocalActorResolver', () => {
	const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';
	const OTHER_DID = 'did:web:other.example';

	const createResolver = ({
		handles = { 'mary.my.id': DID },
		document = {},
	}: {
		handles?: Record<Handle, typeof DID | typeof OTHER_DID>;
		document?: Partial<DidDocument>;
	}) => {
		const resolveHandle = vi.fn<HandleResolver['resolve']>(async (handle) => {
			const did = handles[handle];
			if (did === undefined) {
				throw new Error('no such handle');
			}
			return did;
		});

		const resolveDocument = vi.fn<DidDocumentResolver['resolve']>(async (did) => ({
			id: did,
			alsoKnownAs: ['at://mary.my.id'],
			service: [
				{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' },
			],
			...document,
		}));

		const resolver = new LocalActorResolver({
			handleResolver: { resolve: resolveHandle },
			didDocumentResolver: { resolve: resolveDocument },
		});

		return { resolver, resolveHandle, resolveDocument };
	};

	it.each(['mary.my.id', DID] as const)('resolves %s, verifying both directions', async (actor) => {
		const { resolver, resolveHandle, resolveDocument } = createResolver({});
		const options = { noCache: true };

		expect(await resolver.resolve(actor, options)).toEqual({
			did: DID,
			handle: 'mary.my.id',
			pds: 'https://pds.example/',
		});
		expect(resolveHandle).toHaveBeenCalledExactlyOnceWith('mary.my.id', options);
		expect(resolveDocument).toHaveBeenCalledExactlyOnceWith(DID, options);
	});

	it.each([
		['Mary.My.ID', 'at://mary.my.id', 'mary.my.id'],
		['mary.my.id', 'at://Mary.my.id', 'Mary.my.id'],
	] as const)('ignores case when resolving %s to a document naming %s', async (actor, alias, handle) => {
		const { resolver } = createResolver({
			handles: { [actor]: DID },
			document: { alsoKnownAs: [alias] },
		});

		expect(await resolver.resolve(actor)).toMatchObject({ did: DID, handle });
	});

	it.each<[name: string, actor: Handle | Did, options: Parameters<typeof createResolver>[0]]>([
		['the document names another handle', 'mary.my.id', { document: { alsoKnownAs: ['at://a.example'] } }],
		['the document names no handle', DID, { document: { alsoKnownAs: [] } }],
		['the handle belongs to another DID', DID, { handles: { 'mary.my.id': OTHER_DID } }],
		['the handle does not resolve', DID, { handles: {} }],
	])('marks the handle as invalid if %s', async (_name, actor, options) => {
		const { resolver } = createResolver(options);

		expect(await resolver.resolve(actor)).toMatchObject({ did: DID, handle: 'handle.invalid' });
	});

	it('throws if the handle does not resolve', async () => {
		const { resolver } = createResolver({ handles: {} });

		await expect(resolver.resolve('mary.my.id')).rejects.toMatchObject({
			name: 'ActorResolutionError',
			message: 'failed to resolve handle',
			cause: { message: 'no such handle' },
		});
	});

	it('throws if the document does not resolve', async () => {
		const { resolver, resolveDocument } = createResolver({});
		const cause = new Error('no such document');
		resolveDocument.mockRejectedValue(cause);

		await expect(resolver.resolve(DID)).rejects.toMatchObject({
			name: 'ActorResolutionError',
			message: 'failed to resolve did document',
			cause,
		});
	});

	it('throws if the document has no PDS', async () => {
		const { resolver } = createResolver({ document: { service: [] } });

		await expect(resolver.resolve(DID)).rejects.toMatchObject({
			name: 'ActorResolutionError',
			message: 'missing pds endpoint',
		});
	});
});
