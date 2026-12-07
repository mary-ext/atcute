import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import { type LexiconDoc, lexiconDoc } from '@atcute/lexicon-doc';
import {
	AmbiguousAuthorityError,
	AuthorityNotFoundError,
	FailedLexiconResolutionError,
	InvalidLexiconProofError,
	InvalidLexiconSchemaError,
	InvalidResolvedAuthorityError,
	type LexiconAuthorityResolver,
	type LexiconSchemaResolver,
} from '@atcute/lexicon-resolver';
import type { AtprotoDid, Nsid } from '@atcute/lexicons/syntax';

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { runResolve } from './resolve.ts';

const SAMPLE_DID: AtprotoDid = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';
const SAMPLE_NSID: Nsid = 'com.example.record';

const validDidDoc: DidDocument = {
	id: SAMPLE_DID,
	service: [
		{
			id: '#atproto_pds',
			type: 'AtprotoPersonalDataServer',
			serviceEndpoint: 'https://pds.example.com',
		},
	],
};

const validSchema: LexiconDoc = {
	lexicon: 1,
	id: SAMPLE_NSID,
	defs: {
		main: {
			type: 'object',
			properties: {
				text: { type: 'string' },
			},
		},
	},
};

const mockAuthorityResolver = (impl: () => Promise<AtprotoDid>): LexiconAuthorityResolver => ({
	resolve: impl,
});

const mockDidResolver = (impl: () => Promise<DidDocument>): DidDocumentResolver => ({
	resolve: impl,
});

const mockSchemaResolver = (
	impl: () => Promise<{ uri: string; cid: string; rawSchema: unknown; schema: LexiconDoc }>,
): Pick<LexiconSchemaResolver, 'resolve'> => ({
	resolve: impl,
});

describe('runResolve', () => {
	it('rejects invalid NSID input', async () => {
		const outcome = await runResolve({ nsid: 'not-valid' });
		expect(outcome.ok).toBe(false);
		expect(outcome.exitCode).toBe(1);
		expect(outcome.diagnostics[0]?.code).toBe('resolve_invalid_nsid');
	});

	it('reports DNS hop errors with actionable hints', async () => {
		const notFound = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => {
				throw new AuthorityNotFoundError(SAMPLE_NSID);
			}),
		});
		expect(notFound.ok).toBe(false);
		expect(notFound.result?.lookupDomain).toBe('_lexicon.example.com');
		expect(notFound.result?.hops).toHaveLength(1);
		expect(notFound.result?.hops[0]).toMatchObject({ hop: 'dns', status: 'error' });
		expect(notFound.diagnostics[0]?.code).toBe('resolve_dns_error');
		expect(notFound.diagnostics[0]?.hint).toContain('_lexicon.example.com');

		const ambiguous = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => {
				throw new AmbiguousAuthorityError(SAMPLE_NSID);
			}),
		});
		expect(ambiguous.diagnostics[0]?.message).toContain('multiple');

		const invalidDid = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => {
				throw new InvalidResolvedAuthorityError(SAMPLE_NSID, 'bad-did');
			}),
		});
		expect(invalidDid.diagnostics[0]?.message).toContain('bad-did');
	});

	it('reports DID hop failure when PDS endpoint is missing', async () => {
		const outcome = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => SAMPLE_DID),
			didDocumentResolver: mockDidResolver(async () => ({ id: SAMPLE_DID })),
		});

		expect(outcome.ok).toBe(false);
		expect(outcome.result?.authority).toBe(SAMPLE_DID);
		expect(outcome.result?.hops.map((h) => [h.hop, h.status])).toEqual([
			['dns', 'ok'],
			['did', 'error'],
		]);
		expect(outcome.diagnostics[0]?.code).toBe('resolve_did_error');
	});

	it('reports PDS, proof, and schema hop failures accurately', async () => {
		const pdsFail = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => SAMPLE_DID),
			didDocumentResolver: mockDidResolver(async () => validDidDoc),
			schemaResolver: mockSchemaResolver(async () => {
				throw new FailedLexiconResolutionError(SAMPLE_NSID, { cause: new Error('http 404') });
			}),
		});
		expect(pdsFail.result?.hops.map((h) => [h.hop, h.status])).toEqual([
			['dns', 'ok'],
			['did', 'ok'],
			['pds', 'error'],
		]);
		expect(pdsFail.diagnostics[0]?.code).toBe('resolve_pds_error');

		const proofFail = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => SAMPLE_DID),
			didDocumentResolver: mockDidResolver(async () => validDidDoc),
			schemaResolver: mockSchemaResolver(async () => {
				throw new InvalidLexiconProofError(SAMPLE_NSID, { cause: new Error('bad signature') });
			}),
		});
		expect(proofFail.result?.hops.map((h) => [h.hop, h.status])).toEqual([
			['dns', 'ok'],
			['did', 'ok'],
			['pds', 'ok'],
			['proof', 'error'],
		]);
		expect(proofFail.diagnostics[0]?.code).toBe('resolve_proof_error');

		const schemaFail = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => SAMPLE_DID),
			didDocumentResolver: mockDidResolver(async () => validDidDoc),
			schemaResolver: mockSchemaResolver(async () => {
				const parsed = v.safeParse(lexiconDoc, { lexicon: 1, id: 'bad' });
				throw new InvalidLexiconSchemaError(SAMPLE_NSID, {
					cause: !parsed.success ? new v.ValiError(parsed.issues) : undefined,
				});
			}),
		});
		expect(schemaFail.result?.hops.map((h) => [h.hop, h.status])).toEqual([
			['dns', 'ok'],
			['did', 'ok'],
			['pds', 'ok'],
			['proof', 'ok'],
			['schema', 'error'],
		]);
		expect(schemaFail.diagnostics.every((d) => d.code === 'resolve_schema_error')).toBe(true);
	});

	it('reports lint hop failure while still returning the parsed schema', async () => {
		const badLintSchema: LexiconDoc = {
			lexicon: 1,
			id: SAMPLE_NSID,
			defs: {
				main: {
					type: 'object',
					properties: {
						text: { type: 'string', minLength: 100, maxLength: 10 },
					},
				},
			},
		};

		const outcome = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => SAMPLE_DID),
			didDocumentResolver: mockDidResolver(async () => validDidDoc),
			schemaResolver: mockSchemaResolver(async () => ({
				uri: `at://${SAMPLE_DID}/com.atproto.lexicon.schema/${SAMPLE_NSID}`,
				cid: 'bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
				rawSchema: badLintSchema,
				schema: badLintSchema,
			})),
		});

		expect(outcome.ok).toBe(false);
		expect(outcome.exitCode).toBe(1);
		expect(outcome.result?.schema).toEqual(badLintSchema);
		expect(outcome.result?.hops.map((h) => [h.hop, h.status])).toEqual([
			['dns', 'ok'],
			['did', 'ok'],
			['pds', 'ok'],
			['proof', 'ok'],
			['schema', 'ok'],
			['lint', 'error'],
		]);
		expect(outcome.diagnostics[0]?.code).toBe('resolve_lint_error');
	});

	it('succeeds across all 6 hops and returns resolved schema', async () => {
		const outcome = await runResolve({
			nsid: SAMPLE_NSID,
			authorityResolver: mockAuthorityResolver(async () => SAMPLE_DID),
			didDocumentResolver: mockDidResolver(async () => validDidDoc),
			schemaResolver: mockSchemaResolver(async () => ({
				uri: `at://${SAMPLE_DID}/com.atproto.lexicon.schema/${SAMPLE_NSID}`,
				cid: 'bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
				rawSchema: validSchema,
				schema: validSchema,
			})),
		});

		expect(outcome.ok).toBe(true);
		expect(outcome.exitCode).toBe(0);
		expect(outcome.diagnostics).toEqual([]);
		expect(outcome.result?.hops.map((h) => [h.hop, h.status])).toEqual([
			['dns', 'ok'],
			['did', 'ok'],
			['pds', 'ok'],
			['proof', 'ok'],
			['schema', 'ok'],
			['lint', 'ok'],
		]);
		expect(outcome.result?.schema).toEqual(validSchema);
	});
});
