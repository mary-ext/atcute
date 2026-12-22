import { P256PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { LexiconDoc } from '@atcute/lexicon-doc';
import type { Nsid } from '@atcute/lexicons/syntax';
import { BlockMap, buildRecordProofCar, prepareCommit } from '@atcute/repo';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { LEXICON_SCHEMA_COLLECTION } from '../constants.ts';

import { LexiconSchemaResolver } from './xrpc.ts';

const DID = 'did:plc:ia76kvnndjutgedggx2ibrem';
const NSID = 'com.example.feed.post';

const SCHEMA: LexiconDoc & { $type: string } = {
	$type: LEXICON_SCHEMA_COLLECTION,
	lexicon: 1,
	id: NSID,
	defs: { main: { type: 'object', properties: { text: { type: 'string' } } } },
};

describe('LexiconSchemaResolver', () => {
	let signingKey: P256PrivateKeyExportable;
	let document: DidDocument;

	beforeAll(async () => {
		signingKey = await P256PrivateKeyExportable.createKeypair();
		document = {
			id: DID,
			verificationMethod: [
				{
					id: `${DID}#atproto`,
					type: 'Multikey',
					controller: DID,
					publicKeyMultibase: await signingKey.exportPublicKey('multikey'),
				},
			],
			service: [
				{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' },
			],
		};
	});

	/** creates a repository with a single record in it, and returns the proof for a (possibly different) key */
	const createProof = async (
		record: unknown,
		{ rkey = NSID, provenRkey = rkey }: { rkey?: Nsid; provenRkey?: Nsid } = {},
	) => {
		const { cid, commitBytes, newBlocks, ops } = await prepareCommit({
			did: DID,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: new BlockMap(),
			signer: signingKey,
			writes: [{ action: 'create', collection: LEXICON_SCHEMA_COLLECTION, rkey, record }],
		});

		newBlocks.set(cid, commitBytes);

		return {
			cid: ops[0]!.cid!.$link,
			car: buildRecordProofCar({
				blocks: newBlocks,
				commitBytes,
				collection: LEXICON_SCHEMA_COLLECTION,
				rkey: provenRkey,
			}),
		};
	};

	const createResolver = (respond: () => Response, overrides: Partial<DidDocument> = {}) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
		const resolveDocument = vi.fn(async () => ({ ...document, ...overrides }));
		const resolver = new LexiconSchemaResolver({ didDocumentResolver: { resolve: resolveDocument }, fetch });

		return { fetch, resolveDocument, resolver };
	};

	it('fetches and verifies the record of a schema', async () => {
		const { car, cid } = await createProof(SCHEMA);
		const { fetch, resolveDocument, resolver } = createResolver(() => new Response(car));
		const signal = new AbortController().signal;

		expect(await resolver.resolve(DID, NSID, { signal, noCache: true })).toEqual({
			uri: `at://${DID}/${LEXICON_SCHEMA_COLLECTION}/${NSID}`,
			cid,
			rawSchema: SCHEMA,
			schema: SCHEMA,
		});

		expect(resolveDocument).toHaveBeenCalledExactlyOnceWith(DID, { signal, noCache: true });

		const [input, init] = fetch.mock.calls[0]!;
		const url = new URL(new Request(input).url);
		expect(url.origin + url.pathname).toBe('https://pds.example/xrpc/com.atproto.sync.getRecord');
		expect(Object.fromEntries(url.searchParams)).toEqual({
			did: DID,
			collection: LEXICON_SCHEMA_COLLECTION,
			rkey: NSID,
		});
		expect(init).toMatchObject({
			signal,
			cache: 'no-cache',
			headers: { accept: 'application/vnd.ipld.car' },
		});
	});

	it('throws if the authority has no PDS', async () => {
		const { fetch, resolver } = createResolver(() => new Response(), { service: [] });

		await expect(resolver.resolve(DID, NSID)).rejects.toMatchObject({
			name: 'FailedLexiconResolutionError',
			nsid: NSID,
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each<[name: string, respond: () => Response]>([
		['an error response', () => new Response(null, { status: 400 })],
		['an oversized response', () => new Response(new Uint8Array(1024 * 1024 + 64 * 1024 + 1))],
		[
			'a network error',
			() => {
				throw new TypeError('network error');
			},
		],
	])('throws on %s', async (_name, respond) => {
		const { resolver } = createResolver(respond);

		await expect(resolver.resolve(DID, NSID)).rejects.toMatchObject({
			name: 'FailedLexiconResolutionError',
			cause: expect.any(Error),
		});
	});

	describe('proof', () => {
		it('must be signed by the authority', async () => {
			const { car } = await createProof(SCHEMA);
			const otherKey = await P256PrivateKeyExportable.createKeypair();

			const { resolver } = createResolver(() => new Response(car), {
				verificationMethod: [
					{
						...document.verificationMethod![0]!,
						publicKeyMultibase: await otherKey.exportPublicKey('multikey'),
					},
				],
			});

			await expect(resolver.resolve(DID, NSID)).rejects.toMatchObject({ name: 'InvalidLexiconProofError' });
		});

		it('needs a signing key to be checked against', async () => {
			const { car } = await createProof(SCHEMA);
			const { resolver } = createResolver(() => new Response(car), { verificationMethod: [] });

			await expect(resolver.resolve(DID, NSID)).rejects.toMatchObject({ name: 'InvalidLexiconProofError' });
		});

		it('must include the record', async () => {
			const { car } = await createProof(SCHEMA, { rkey: 'com.example.feed.like', provenRkey: NSID });
			const { resolver } = createResolver(() => new Response(car));

			await expect(resolver.resolve(DID, NSID)).rejects.toMatchObject({ name: 'InvalidLexiconProofError' });
		});

		it('must be a CAR archive', async () => {
			const { resolver } = createResolver(() => new Response('hello'));

			await expect(resolver.resolve(DID, NSID)).rejects.toMatchObject({ name: 'InvalidLexiconProofError' });
		});
	});

	it.each([
		['another $type', { ...SCHEMA, $type: 'com.example.other' }],
		['another id', { ...SCHEMA, id: 'com.example.feed.like' }],
		['invalid definitions', { ...SCHEMA, defs: { main: { type: 'hello' } } }],
	])('rejects a record with %s', async (_name, record) => {
		const { car } = await createProof(record);
		const { resolver } = createResolver(() => new Response(car));

		await expect(resolver.resolve(DID, NSID)).rejects.toMatchObject({
			name: 'InvalidLexiconSchemaError',
			nsid: NSID,
		});
	});
});
