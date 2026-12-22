import { type PrivateKey, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { createSpaceCredential } from '@atcute/space/token';

export const AUTHORITY: Did = 'did:example:authority';
export const AUTHORITY_PDS = 'https://authority.example';
export const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;
export const OTHER_SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/random`;

/** input of `com.atproto.space.authorizeSpaceSync` */
export interface AuthorizeInput {
	space: SpaceRef;
	credentialKey: `did:key:${string}`;
	delegationToken?: string;
	clientAttestation?: string;
	notify?: { endpoint: string; token: string };
}

/**
 * builds a DID document
 *
 * @param did account DID
 * @param options its PDS, and its multikeys by their id
 * @returns DID document
 */
export const didDoc = (
	did: Did,
	{ pds, keys = {} }: { pds?: string; keys?: Record<string, string> } = {},
): DidDocument => ({
	'@context': ['https://www.w3.org/ns/did/v1'],
	id: did,
	verificationMethod: Object.entries(keys).map(([id, multikey]) => ({
		id: `${did}#${id}`,
		type: 'Multikey',
		controller: did,
		publicKeyMultibase: multikey,
	})),
	service: pds ? [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] : [],
});

/** responds with an XRPC error */
export const xrpcError = (error: string, status = 400): Response => {
	return Response.json({ error, message: error }, { status });
};

/** a point which code under test stops at until released */
export interface Gate {
	/** resolves once something is waiting at the gate */
	entered: Promise<void>;
	/** waits at the gate; rejects if the signal aborts while doing so */
	pass(signal?: AbortSignal | null): Promise<void>;
	release(): void;
}

export const createGate = (): Gate => {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();

	return {
		entered: entered.promise,
		pass(signal) {
			entered.resolve();

			return new Promise((resolve, reject) => {
				signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
				void released.promise.then(resolve);
			});
		},
		release: released.resolve,
	};
};

export interface FakeAuthority {
	keypair: PrivateKey;
	/** inputs received so far, along with the origin they were sent to */
	calls: (AuthorizeInput & { origin: string })[];
	/** intercepts requests; nothing is minted if it returns a response */
	intercept?: (input: AuthorizeInput, init: RequestInit) => Response | void | Promise<Response | void>;
	/** options that credentials are minted with */
	mint: Partial<Parameters<typeof createSpaceCredential>[0]>;
	didResolver: DidDocumentResolver;
	fetch: typeof fetch;
}

/**
 * creates a space authority which hands out credentials to anyone
 *
 * @returns the authority. its `intercept` and `mint` may be changed at any point
 */
export const createAuthority = async (): Promise<FakeAuthority> => {
	const authority: FakeAuthority = {
		keypair: await Secp256k1PrivateKeyExportable.createKeypair(),
		calls: [],
		mint: {},
		didResolver: { resolve: async (did) => didDoc(did, { pds: AUTHORITY_PDS }) },
		async fetch(input, init) {
			const request = new Request(input, init);
			const { origin, pathname } = new URL(request.url);
			if (pathname !== '/xrpc/com.atproto.space.authorizeSpaceSync') {
				return xrpcError('MethodNotImplemented', 501);
			}

			const body: AuthorizeInput = await request.json();
			authority.calls.push({ ...body, origin });

			const intercepted = await authority.intercept?.(body, init ?? {});
			if (intercepted !== undefined) {
				return intercepted;
			}

			const credential = await createSpaceCredential({
				iss: AUTHORITY,
				sub: body.space,
				keyId: body.credentialKey,
				keypair: authority.keypair,
				...authority.mint,
			});

			return Response.json({ credential, spaceRev: '3kbcq3p7ad42b' });
		},
	};

	return authority;
};
