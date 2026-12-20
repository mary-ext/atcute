import { describe, expect, it } from 'vitest';

import {
	TEST_DID,
	TEST_ISSUER,
	TEST_PDS,
	getRequestUrl,
	makeAsMetadata,
	makePrMetadata,
	useTestEnv,
} from './_test-util/harness.ts';
import { ResolverError } from './errors.ts';
import { resolveFromIdentifier, resolveFromService } from './resolvers.ts';

const env = useTestEnv();

describe('resolvers', () => {
	describe('resolveFromIdentifier', () => {
		it('resolves identity, protected resource metadata, and authorization server metadata', async () => {
			env.mockFetch.mockImplementation(async (input, init) => {
				expect(init?.redirect).toBe('manual');
				const url = getRequestUrl(input);

				if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
					return new Response(JSON.stringify(makePrMetadata()), {
						status: 200,
						headers: { 'content-type': 'application/json; charset=utf-8' },
					});
				}
				if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
					return Response.json(makeAsMetadata({ protected_resources: [TEST_PDS] }));
				}

				throw new Error(`unexpected fetch: ${url}`);
			});

			const result = await resolveFromIdentifier('alice.example.com');
			expect(result.identity.did).toBe(TEST_DID);
			expect(result.metadata.issuer).toBe(TEST_ISSUER);
		});

		it('rejects when protected_resources excludes the resource server', async () => {
			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata());
				}
				if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
					return Response.json(makeAsMetadata({ protected_resources: ['https://other-pds.example.com'] }));
				}
				throw new Error(`unexpected fetch: ${url}`);
			});

			await expect(resolveFromIdentifier('alice.example.com')).rejects.toThrow(ResolverError);
		});
	});

	describe('resolveFromService', () => {
		it('resolves a PDS via protected resource metadata and strips any path on host URL', async () => {
			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata());
				}
				if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
					return Response.json(makeAsMetadata());
				}
				throw new Error(`unexpected fetch: ${url}`);
			});

			const { metadata } = await resolveFromService(`${TEST_PDS}/xrpc/something`);
			expect(metadata.issuer).toBe(TEST_ISSUER);
		});

		it('falls back to authorization server metadata for entryway/AS hosts', async () => {
			const entryway = 'https://bsky.social';

			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === `${entryway}/.well-known/oauth-protected-resource`) {
					return new Response('Not Found', { status: 404 });
				}
				if (url === `${entryway}/.well-known/oauth-authorization-server`) {
					return Response.json(makeAsMetadata({ issuer: entryway }));
				}
				throw new Error(`unexpected fetch: ${url}`);
			});

			const { metadata } = await resolveFromService(entryway);
			expect(metadata.issuer).toBe(entryway);
		});

		it('rethrows the original protected-resource ResolverError if the AS fallback also fails', async () => {
			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata({ authorization_servers: [] }));
				}
				if (url === `${TEST_PDS}/.well-known/oauth-authorization-server`) {
					return new Response('Not Found', { status: 404 });
				}
				throw new Error(`unexpected fetch: ${url}`);
			});

			await expect(resolveFromService(TEST_PDS)).rejects.toThrow(
				'expected exactly one authorization server in the listing',
			);
		});

		it('does not fall back when protected resource fetch throws a non-ResolverError', async () => {
			env.mockFetch.mockRejectedValueOnce(new TypeError('network failure'));

			await expect(resolveFromService(TEST_PDS)).rejects.toThrow('network failure');
			expect(env.mockFetch).toHaveBeenCalledTimes(1);
		});
	});

	describe('metadata validation', () => {
		it.each([
			['non-200 status', () => new Response('Not Found', { status: 404 })],
			[
				'redirect response',
				() => new Response(null, { status: 302, headers: { location: 'https://other.example.com' } }),
			],
			[
				'non-JSON content-type',
				() => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
			],
		])('throws ResolverError on %s', async (_, makeResponse) => {
			env.mockFetch.mockImplementation(async () => makeResponse());

			await expect(resolveFromIdentifier('alice.example.com')).rejects.toThrow(ResolverError);
		});

		it.each([
			['mismatched resource', makePrMetadata({ resource: 'https://other.example.com' })],
			['missing authorization_servers', makePrMetadata({ authorization_servers: undefined })],
			['empty authorization_servers', makePrMetadata({ authorization_servers: [] })],
			[
				'multiple authorization_servers',
				makePrMetadata({ authorization_servers: [TEST_ISSUER, 'https://auth2.example.com'] }),
			],
		])('rejects invalid protected resource metadata: %s', async (_, prMetadata) => {
			env.mockFetch.mockResolvedValueOnce(Response.json(prMetadata));

			await expect(resolveFromIdentifier('alice.example.com')).rejects.toThrow(ResolverError);
		});

		it.each([
			['mismatched issuer', makeAsMetadata({ issuer: 'https://evil.example.com' })],
			[
				'javascript authorization_endpoint',
				makeAsMetadata({ authorization_endpoint: 'javascript:alert(1)' }),
			],
			['malformed authorization_endpoint', makeAsMetadata({ authorization_endpoint: 'not a url' })],
			[
				'missing client_id_metadata_document_supported',
				makeAsMetadata({ client_id_metadata_document_supported: false }),
			],
			[
				'missing pushed_authorization_request_endpoint',
				makeAsMetadata({ pushed_authorization_request_endpoint: '' }),
			],
			['response_types_supported lacking code', makeAsMetadata({ response_types_supported: ['token'] })],
		])('rejects invalid authorization server metadata: %s', async (_, asMetadata) => {
			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata());
				}
				return Response.json(asMetadata);
			});

			await expect(resolveFromIdentifier('alice.example.com')).rejects.toThrow(ResolverError);
		});

		it('accepts authorization server metadata when response_types_supported is omitted', async () => {
			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata());
				}
				return Response.json(makeAsMetadata({ response_types_supported: undefined }));
			});

			const { metadata } = await resolveFromIdentifier('alice.example.com');
			expect(metadata.issuer).toBe(TEST_ISSUER);
		});
	});
});
