import type { ResolvedActor } from '@atcute/identity-resolver';
import type { ActorIdentifier } from '@atcute/lexicons';

import { identityResolver } from './config.ts';
import { ResolverError } from './errors.ts';
import { extractContentType } from './http.ts';
import type { AuthorizationServerMetadata, ProtectedResourceMetadata } from './types.ts';

const isHttpUrl = (value: string): boolean => {
	try {
		const { protocol } = new URL(value);
		return protocol === 'https:' || protocol === 'http:';
	} catch {
		return false;
	}
};

// metadata is checked selectively, not validated against the full OAuth schemas
const fetchMetadata = async <T>(url: URL): Promise<T> => {
	const response = await fetch(url.href, {
		redirect: 'manual',
		headers: {
			accept: 'application/json',
		},
	});

	if (response.status !== 200 || extractContentType(response.headers) !== 'application/json') {
		await response.body?.cancel();
		throw new ResolverError(`unexpected response`);
	}

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	return (await response.json()) as T;
};

const getAuthorizationServerMetadata = async (host: string): Promise<AuthorizationServerMetadata> => {
	const url = new URL('/.well-known/oauth-authorization-server', host);
	const metadata = await fetchMetadata<AuthorizationServerMetadata>(url);

	if (metadata.issuer !== url.origin) {
		throw new ResolverError(`unexpected issuer`);
	}
	if (!isHttpUrl(metadata.authorization_endpoint)) {
		throw new ResolverError(`authorization server provided incorrect authorization endpoint`);
	}
	if (!metadata.client_id_metadata_document_supported) {
		throw new ResolverError(`authorization server does not support 'client_id_metadata_document'`);
	}
	if (!metadata.pushed_authorization_request_endpoint) {
		throw new ResolverError(`authorization server does not support 'pushed_authorization_request'`);
	}
	if (metadata.response_types_supported && !metadata.response_types_supported.includes('code')) {
		throw new ResolverError(`authorization server does not support 'code' response type`);
	}

	return metadata;
};

const getMetadataFromResourceServer = async (host: string): Promise<AuthorizationServerMetadata> => {
	const url = new URL('/.well-known/oauth-protected-resource', host);
	const rs = await fetchMetadata<ProtectedResourceMetadata>(url);

	if (rs.resource !== url.origin) {
		throw new ResolverError(`unexpected resource`);
	}
	if (rs.authorization_servers?.length !== 1) {
		throw new ResolverError(`expected exactly one authorization server in the listing`);
	}

	const as = await getAuthorizationServerMetadata(rs.authorization_servers[0]!);

	if (as.protected_resources && !as.protected_resources.includes(rs.resource)) {
		throw new ResolverError(`server is not in authorization server's jurisdiction`);
	}

	return as;
};

export const resolveFromIdentifier = async (
	ident: ActorIdentifier,
): Promise<{ identity: ResolvedActor; metadata: AuthorizationServerMetadata }> => {
	const identity = await identityResolver.resolve(ident);

	return {
		identity: identity,
		metadata: await getMetadataFromResourceServer(identity.pds),
	};
};

export const resolveFromService = async (
	host: string,
): Promise<{ metadata: AuthorizationServerMetadata }> => {
	try {
		return { metadata: await getMetadataFromResourceServer(host) };
	} catch (err) {
		if (err instanceof ResolverError) {
			try {
				return { metadata: await getAuthorizationServerMetadata(host) };
			} catch {
				// fall through to rethrow the original resource-server error
			}
		}

		throw err;
	}
};
