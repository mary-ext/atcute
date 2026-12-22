import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did } from '@atcute/lexicons/syntax';
import { toBase58Btc } from '@atcute/multibase';
import { createSpaceCredential } from '@atcute/space/token';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { AUTHORITY, OTHER_SPACE, SPACE, createGate, didDoc } from './_test-util/authority.ts';
import { credentialHeaders } from './credentials.ts';
import {
	SpaceCredentialVerifier,
	type SpaceCredentialVerifierOptions,
	type VerifySpaceCredentialCallOptions,
} from './verifier.ts';

type Keypair = Secp256k1PrivateKeyExportable | P256PrivateKeyExportable;
type Resolve = DidDocumentResolver['resolve'];

const SERVICE: Did = 'did:web:api.example.com';
const OTHER_SERVICE: Did = 'did:web:other.example.com';

const multikeyDoc = async (keypair: Keypair): Promise<DidDocument> => {
	return didDoc(AUTHORITY, { keys: { atproto: await keypair.exportPublicKey('multikey') } });
};

/** describes the key using the verification methods from before Multikey */
const legacyDoc = async (keypair: Keypair): Promise<DidDocument> => ({
	id: AUTHORITY,
	verificationMethod: [
		{
			id: '#atproto',
			type:
				keypair.type === 'p256' ? 'EcdsaSecp256r1VerificationKey2019' : 'EcdsaSecp256k1VerificationKey2019',
			controller: AUTHORITY,
			publicKeyMultibase: `z${toBase58Btc(await keypair.exportPublicKey('raw'))}`,
		},
	],
});

const signHeaders = async (authorityKey: Keypair, audience = SERVICE) => {
	const holderKey = await P256PrivateKeyExportable.createKeypair();
	const keyId = await holderKey.exportPublicKey('did');

	const token = await createSpaceCredential({ iss: AUTHORITY, sub: SPACE, keyId, keypair: authorityKey });
	const now = Date.now();
	const headers = await credentialHeaders(
		{
			token,
			space: SPACE,
			keypair: holderKey,
			keyId,
			issuedAt: now,
			expiresAt: now + 600_000,
			renewAt: now + 540_000,
		},
		audience,
	);

	return { headers, keyId };
};

const setup = (resolver: Resolve, options?: Partial<SpaceCredentialVerifierOptions>) => {
	const resolve = vi.fn(resolver);
	const verifier = new SpaceCredentialVerifier({ audience: SERVICE, didResolver: { resolve }, ...options });

	return { verifier, resolve };
};

/** resolves to another document when the cache is bypassed */
const cachedThenFresh = (cached: DidDocument, fresh: DidDocument): Resolve => {
	return async (_did, options) => (options?.noCache ? fresh : cached);
};

const EMPTY_DOC: DidDocument = { id: AUTHORITY };

let authorityKey: Secp256k1PrivateKeyExportable;
let authorityDoc: DidDocument;
/** headers signed on behalf of `authorityKey`, for `SERVICE` */
let headers: Record<string, string>;

beforeAll(async () => {
	authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
	authorityDoc = await multikeyDoc(authorityKey);
	({ headers } = await signHeaders(authorityKey));
});

describe('authority keys', () => {
	it.each([
		['a secp256k1 Multikey', Secp256k1PrivateKeyExportable, multikeyDoc],
		['a P-256 Multikey', P256PrivateKeyExportable, multikeyDoc],
		['a legacy secp256k1 key', Secp256k1PrivateKeyExportable, legacyDoc],
		['a legacy P-256 key', P256PrivateKeyExportable, legacyDoc],
	])('can be %s', async (_name, PrivateKey, createDoc) => {
		const keypair = await PrivateKey.createKeypair();
		const doc = await createDoc(keypair);
		const { verifier } = setup(async () => doc);
		const signed = await signHeaders(keypair);

		await expect(verifier.verify(new Headers(signed.headers), { space: SPACE })).resolves.toMatchObject({
			ok: true,
			value: { space: SPACE, authority: AUTHORITY, audience: SERVICE, keyId: signed.keyId },
		});
	});

	it('are looked up again after being rotated, including across curves', async () => {
		const newKey = await P256PrivateKeyExportable.createKeypair();
		const { verifier, resolve } = setup(cachedThenFresh(authorityDoc, await multikeyDoc(newKey)));
		const signed = await signHeaders(newKey);

		await expect(verifier.verify(signed.headers, { space: SPACE })).resolves.toMatchObject({ ok: true });
		expect(resolve.mock.calls).toEqual([
			[AUTHORITY, expect.objectContaining({ noCache: false })],
			[AUTHORITY, expect.objectContaining({ noCache: true })],
		]);
	});

	it('are looked up again when missing from the cached document', async () => {
		const { verifier, resolve } = setup(cachedThenFresh(EMPTY_DOC, authorityDoc));

		await expect(verifier.verify(headers, { space: SPACE })).resolves.toMatchObject({ ok: true });
		expect(resolve).toHaveBeenCalledTimes(2);
	});

	it('are looked up again only once, even if the signature then does not match', async () => {
		const otherDoc = await multikeyDoc(await Secp256k1PrivateKeyExportable.createKeypair());
		const { verifier, resolve } = setup(cachedThenFresh(EMPTY_DOC, otherDoc));

		await expect(verifier.verify(headers, { space: SPACE })).resolves.toMatchObject({
			ok: false,
			error: 'BadJwtSignature',
		});
		expect(resolve).toHaveBeenCalledTimes(2);
	});

	it.each([
		['missing', EMPTY_DOC],
		['malformed', didDoc(AUTHORITY, { keys: { atproto: 'not-valid-multibase' } })],
	])('fail verification when %s', async (_name, doc) => {
		const { verifier, resolve } = setup(async () => doc);

		await expect(verifier.verify(headers, { space: SPACE })).resolves.toMatchObject({
			ok: false,
			error: 'BadJwtIss',
		});
		expect(resolve).toHaveBeenCalledTimes(2);
	});
});

describe('authority resolution', () => {
	it('reports a failing resolver', async () => {
		const { verifier } = setup(() => Promise.reject(new Error('plc unreachable')));

		await expect(verifier.verify(headers, { space: SPACE })).resolves.toMatchObject({
			ok: false,
			error: 'DidResolutionFailed',
		});
	});

	it('gives up on a resolver which takes too long', async () => {
		const timeout = new AbortController();
		using spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);

		const gate = createGate();
		const { verifier } = setup(
			async (_did, options) => {
				await gate.pass(options?.signal);
				return authorityDoc;
			},
			{ didResolveTimeout: 1_234 },
		);

		const result = verifier.verify(headers, { space: SPACE });
		await gate.entered;
		timeout.abort(new DOMException('timed out', 'TimeoutError'));

		await expect(result).resolves.toMatchObject({ ok: false, error: 'DidResolutionFailed' });
		expect(spy).toHaveBeenCalledWith(1_234);
	});
});

describe('aborting', () => {
	const reason = new Error('request closed');

	it('rejects with the reason when already aborted', async () => {
		const { verifier, resolve } = setup(async () => authorityDoc);

		await expect(verifier.verify(headers, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('rejects with the reason before resolving the authority', async () => {
		const { verifier, resolve } = setup(async () => authorityDoc, { didResolveTimeout: null });
		const controller = new AbortController();

		// proof of possession is still being checked by then
		const result = verifier.verify(headers, { signal: controller.signal });
		queueMicrotask(() => controller.abort(reason));

		await expect(result).rejects.toBe(reason);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('rejects with the reason while resolving the authority', async () => {
		const gate = createGate();
		const { verifier } = setup(
			async (_did, options) => {
				await gate.pass(options?.signal);
				return authorityDoc;
			},
			{ didResolveTimeout: null },
		);
		const controller = new AbortController();

		const result = verifier.verify(headers, { signal: controller.signal });
		await gate.entered;
		controller.abort(reason);

		await expect(result).rejects.toBe(reason);
	});
});

describe('expectations', () => {
	it.each<[string, VerifySpaceCredentialCallOptions, string]>([
		['audience', { audience: SERVICE }, 'BadSpaceAudience'],
		['space', { space: OTHER_SPACE }, 'InvalidCredential'],
	])('reject another %s without resolving the authority', async (_name, options, error) => {
		const { verifier, resolve } = setup(async () => authorityDoc, { audience: null });
		const signed = await signHeaders(authorityKey, OTHER_SERVICE);

		await expect(verifier.verify(signed.headers, options)).resolves.toMatchObject({ ok: false, error });
		expect(resolve).not.toHaveBeenCalled();
	});

	it('can be given for each call', async () => {
		const { verifier, resolve } = setup(async () => authorityDoc, { audience: null });
		const signed = await signHeaders(authorityKey, OTHER_SERVICE);

		await expect(
			verifier.verify(signed.headers, { audience: OTHER_SERVICE, space: SPACE }),
		).resolves.toMatchObject({ ok: true, value: { audience: OTHER_SERVICE, space: SPACE } });
		expect(resolve).toHaveBeenCalledTimes(1);
	});
});

describe('option validation', () => {
	it.each<[string, Partial<SpaceCredentialVerifierOptions>, typeof TypeError | typeof RangeError]>([
		['an invalid audience', { audience: 'did:bad:not valid' }, TypeError],
		['a timeout of zero', { didResolveTimeout: 0 }, RangeError],
		['a timeout of NaN', { didResolveTimeout: Number.NaN }, RangeError],
	])('refuses to construct with %s', (_name, options, type) => {
		expect(() => setup(async () => authorityDoc, options)).toThrow(type);
	});

	it.each<[string, VerifySpaceCredentialCallOptions]>([
		['audience', { audience: 'did:bad:not valid' }],
		['space', { space: 'at:space/did:bad:not valid/com.example.a/bad space' }],
	])('throws when verifying against an invalid %s', async (_name, options) => {
		const { verifier } = setup(async () => authorityDoc);

		await expect(verifier.verify({}, options)).rejects.toThrow(TypeError);
	});
});
