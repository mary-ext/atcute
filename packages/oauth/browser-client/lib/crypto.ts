import { toBase64Url } from '@atcute/multibase';
import { encodeUtf8, randomBytes } from '@atcute/uint8array';

import type { DpopPrivateJwk } from './types.ts';

const EC_KEY_PARAMS: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };
const EC_SIGN_PARAMS: EcdsaParams = { name: 'ECDSA', hash: 'SHA-256' };

const getCryptoSubtle = (): SubtleCrypto => {
	const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
	if (subtle === undefined) {
		throw new Error(`SubtleCrypto API is unavailable, a secure context is required`);
	}

	return subtle;
};

/** caches imported CryptoKeys by private scalar `d`, surviving localStorage JSON round-trips */
const keyCache = new Map<string, CryptoKey>();

const cacheKey = (scalar: string, key: CryptoKey): void => {
	if (keyCache.size >= 32) {
		keyCache.clear();
	}
	keyCache.set(scalar, key);
};

const encodeJson = (value: unknown): string => {
	return toBase64Url(encodeUtf8(JSON.stringify(value)));
};

const importDpopKey = async (subtle: SubtleCrypto, jwk: DpopPrivateJwk): Promise<CryptoKey> => {
	const cached = keyCache.get(jwk.d);
	if (cached !== undefined) {
		return cached;
	}

	const key = await subtle.importKey(
		'jwk',
		{ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
		EC_KEY_PARAMS,
		false,
		['sign'],
	);

	cacheKey(jwk.d, key);

	return key;
};

/**
 * generates cryptographically random bytes encoded as base64url.
 *
 * @param byteLength number of random bytes
 * @returns base64url string
 */
export const randomBase64Url = (byteLength: number): string => {
	return toBase64Url(randomBytes(byteLength));
};

/**
 * computes a SHA-256 digest encoded as base64url.
 *
 * @param input string to hash
 * @returns base64url-encoded SHA-256 hash
 */
export const sha256Base64Url = async (input: string): Promise<string> => {
	const digest = await getCryptoSubtle().digest('SHA-256', encodeUtf8(input));
	return toBase64Url(new Uint8Array(digest));
};

/**
 * generates a PKCE S256 verifier and challenge pair.
 *
 * @returns verifier, challenge, and method
 */
export const generatePkce = async (): Promise<{ verifier: string; challenge: string; method: 'S256' }> => {
	const verifier = randomBase64Url(48);
	const challenge = await sha256Base64Url(verifier);

	return { verifier, challenge, method: 'S256' };
};

/**
 * generates a new ES256 (P-256) DPoP private JWK.
 *
 * @returns private JWK with its CryptoKey cached
 */
export const generateDpopKey = async (): Promise<DpopPrivateJwk> => {
	const subtle = getCryptoSubtle();
	const pair = await subtle.generateKey(EC_KEY_PARAMS, true, ['sign', 'verify']);
	const exported = await subtle.exportKey('jwk', pair.privateKey);

	const jwk: DpopPrivateJwk = {
		kty: 'EC',
		crv: 'P-256',
		alg: 'ES256',
		x: exported.x!,
		y: exported.y!,
		d: exported.d!,
	};

	cacheKey(jwk.d, pair.privateKey);

	return jwk;
};

export type DpopProofSigner = (htm: string, htu: string, nonce?: string, ath?: string) => Promise<string>;

/**
 * creates a DPoP proof signer bound to a P-256 private JWK.
 *
 * @param jwk ES256 private JWK
 * @returns signing function producing compact JWS proofs
 */
export const createDpopProofSigner = (jwk: DpopPrivateJwk): DpopProofSigner => {
	const headerSegment = encodeJson({
		alg: 'ES256',
		typ: 'dpop+jwt',
		jwk: { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y },
	});

	let keyPromise: Promise<CryptoKey> | undefined;

	return async (htm, htu, nonce, ath) => {
		const subtle = getCryptoSubtle();
		const key = await (keyPromise ??= importDpopKey(subtle, jwk));

		const payloadSegment = encodeJson({
			htm,
			htu,
			iat: Math.floor(Date.now() / 1_000),
			jti: randomBase64Url(16),
			nonce,
			ath,
		});

		const signingInput = `${headerSegment}.${payloadSegment}`;
		const signature = await subtle.sign(EC_SIGN_PARAMS, key, encodeUtf8(signingInput));

		return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
	};
};
