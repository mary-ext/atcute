import {
	type DidKeyString,
	P256_PUBLIC_PREFIX,
	compressPoint,
	getPublicKeyFromDidController,
	isCompressedPoint,
	isUncompressedPoint,
	parseDidKey,
	uncompressP256Point,
} from '@atcute/crypto';
import { fromBase64Url, toBase58Btc } from '@atcute/multibase';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { type Result, SpaceKemError } from './errors.ts';

/** result of an HPKE encapsulation against a recipient's `#atproto_kem` key */
export interface HpkeEncapsulation {
	/** ephemeral P-256 public key as a `did:key:zDna...`, sent in `Accept-Signature` `keyid` */
	readonly keyShare: DidKeyString;
	/** 32-byte exported MAC shared secret */
	readonly secret: Uint8Array<ArrayBuffer>;
}

// RFC 9180 §6.2 constants for DHKEM(P-256, HKDF-SHA256) + HKDF-SHA256 + Export-only AEAD
const HPKE_VERSION = encodeUtf8('HPKE-v1');
const HPKE_INFO = encodeUtf8('atproto-mac');
const KEM_ID = concat([encodeUtf8('KEM'), Uint8Array.of(0x00, 0x10)]);
const SUITE_ID = concat([
	encodeUtf8('HPKE'),
	Uint8Array.of(0x00, 0x10), // DHKEM(P-256, HKDF-SHA256)
	Uint8Array.of(0x00, 0x01), // HKDF-SHA256
	Uint8Array.of(0xff, 0xff), // Export-only AEAD
]);

const MODE_BASE = Uint8Array.of(0x00);
const EMPTY = new Uint8Array(0);
const ZEROS_32 = new Uint8Array(32);

const ECDH_P256: EcKeyImportParams = { name: 'ECDH', namedCurve: 'P-256' };
const HMAC_SHA256: HmacImportParams = { name: 'HMAC', hash: 'SHA-256' };

// RFC 5958 PKCS#8 wrapper prefix for a 32-byte raw P-256 private scalar
const PKCS8_P256_PREFIX = Uint8Array.from([
	0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
	0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x27, 0x30, 0x25, 0x02, 0x01, 0x01, 0x04, 0x20,
]);

const uint16be = (n: number): Uint8Array<ArrayBuffer> => {
	return Uint8Array.of((n >>> 8) & 0xff, n & 0xff);
};

const hmacSha256 = async (
	keyBytes: Uint8Array<ArrayBuffer>,
	data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> => {
	const key = await crypto.subtle.importKey('raw', keyBytes, HMAC_SHA256, false, ['sign']);
	return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
};

const hkdfExtractSha256 = (
	salt: Uint8Array<ArrayBuffer>,
	ikm: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> => {
	return hmacSha256(salt.length === 0 ? ZEROS_32 : salt, ikm);
};

const hkdfExpandSha256 = async (
	prk: Uint8Array<ArrayBuffer>,
	info: Uint8Array<ArrayBuffer>,
	length: number,
): Promise<Uint8Array<ArrayBuffer>> => {
	const n = Math.ceil(length / 32);
	const okm = new Uint8Array(n * 32);
	let prev: Uint8Array<ArrayBuffer> = EMPTY;

	for (let i = 1; i <= n; i++) {
		prev = await hmacSha256(prk, concat([prev, info, Uint8Array.of(i)]));
		okm.set(prev, (i - 1) * 32);
	}

	return okm.subarray(0, length);
};

const labeledExtract = (
	suiteId: Uint8Array<ArrayBuffer>,
	salt: Uint8Array<ArrayBuffer>,
	label: string,
	ikm: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> => {
	return hkdfExtractSha256(salt, concat([HPKE_VERSION, suiteId, encodeUtf8(label), ikm]));
};

const labeledExpand = (
	suiteId: Uint8Array<ArrayBuffer>,
	prk: Uint8Array<ArrayBuffer>,
	label: string,
	info: Uint8Array<ArrayBuffer>,
	length: number,
): Promise<Uint8Array<ArrayBuffer>> => {
	return hkdfExpandSha256(
		prk,
		concat([uint16be(length), HPKE_VERSION, suiteId, encodeUtf8(label), info]),
		length,
	);
};

const deriveSharedSecret = async (
	dh: Uint8Array<ArrayBuffer>,
	enc: Uint8Array<ArrayBuffer>,
	pkRm: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> => {
	const eaePrk = await labeledExtract(KEM_ID, EMPTY, 'eae_prk', dh);
	const kemSecret = await labeledExpand(KEM_ID, eaePrk, 'shared_secret', concat([enc, pkRm]), 32);

	const pskIdHash = await labeledExtract(SUITE_ID, EMPTY, 'psk_id_hash', EMPTY);
	const infoHash = await labeledExtract(SUITE_ID, EMPTY, 'info_hash', HPKE_INFO);
	const context = concat([MODE_BASE, pskIdHash, infoHash]);
	const secret = await labeledExtract(SUITE_ID, kemSecret, 'secret', EMPTY);
	const exporterSecret = await labeledExpand(SUITE_ID, secret, 'exp', context, 32);

	return labeledExpand(SUITE_ID, exporterSecret, 'sec', EMPTY, 32);
};

const toUncompressedP256 = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
	if (isUncompressedPoint(bytes) && bytes.length === 65) {
		return bytes.slice();
	}
	if (isCompressedPoint(bytes) && bytes.length === 33) {
		return uncompressP256Point(bytes);
	}
	throw new SpaceKemError(`invalid P-256 public key bytes`);
};

const p256DidKeyToUncompressed = (didKey: string): Uint8Array<ArrayBuffer> => {
	let parsed: ReturnType<typeof parseDidKey>;
	try {
		parsed = parseDidKey(didKey);
	} catch (cause) {
		throw new SpaceKemError(`invalid KEM key`, { cause });
	}

	if (parsed.type !== 'p256') {
		throw new SpaceKemError(`KEM key must be a P-256 did:key`);
	}

	try {
		return toUncompressedP256(parsed.publicKeyBytes);
	} catch (cause) {
		throw new SpaceKemError(`invalid KEM key`, { cause });
	}
};

const uncompressedP256ToDidKey = (uncompressed: Uint8Array): DidKeyString => {
	const compressed = compressPoint(uncompressed);
	return `did:key:z${toBase58Btc(concat([P256_PUBLIC_PREFIX, compressed]))}`;
};

const extractUncompressedFromPrivateKey = async (privateKey: CryptoKey): Promise<Uint8Array<ArrayBuffer>> => {
	const jwk = await crypto.subtle.exportKey('jwk', privateKey);
	if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
		throw new SpaceKemError(`recipient private key JWK missing public coordinates`);
	}

	const x = fromBase64Url(jwk.x);
	const y = fromBase64Url(jwk.y);
	if (x.length !== 32 || y.length !== 32) {
		throw new SpaceKemError(`invalid P-256 public coordinates in recipient key`);
	}

	const out = new Uint8Array(65);
	out[0] = 0x04;
	out.set(x, 1);
	out.set(y, 33);
	return out;
};

/**
 * converts `#atproto_kem` DID document verification material (`Multikey` or
 * `EcdsaSecp256r1VerificationKey2019`) into a normalized P-256 `did:key`.
 *
 * @param material DID verification material from `getAtprotoKemVerificationMaterial`
 * @returns P-256 `did:key` string, or a `SpaceKemError`
 */
export const p256DidKeyFromVerificationMaterial = (material: {
	type: string;
	publicKeyMultibase: string;
}): Result<DidKeyString, SpaceKemError> => {
	try {
		const found = getPublicKeyFromDidController(material);
		if (found.type !== 'p256') {
			return { ok: false, error: new SpaceKemError(`KEM key must be a P-256 key`) };
		}

		const uncompressed = toUncompressedP256(found.publicKeyBytes);
		return { ok: true, value: uncompressedP256ToDidKey(uncompressed) };
	} catch (cause) {
		return {
			ok: false,
			error: cause instanceof SpaceKemError ? cause : new SpaceKemError(`invalid KEM key`, { cause }),
		};
	}
};

/**
 * syncer side: generates a fresh ephemeral P-256 keypair and derives a 32-byte MAC shared secret against the
 * author's `#atproto_kem` `did:key` using HPKE Export-only `DHKEM(P-256, HKDF-SHA256)`.
 *
 * @param recipientKemDidKey author's `#atproto_kem` P-256 `did:key`
 * @returns ephemeral `keyShare` `did:key` and 32-byte `secret`
 * @throws {SpaceKemError} if `recipientKemDidKey` is not a valid P-256 `did:key`
 */
export const encapsulateSpaceMacKey = async (recipientKemDidKey: string): Promise<HpkeEncapsulation> => {
	const pkRm = p256DidKeyToUncompressed(recipientKemDidKey);
	let recipientPubKey: CryptoKey;
	try {
		recipientPubKey = await crypto.subtle.importKey('raw', pkRm, ECDH_P256, false, []);
	} catch (cause) {
		throw new SpaceKemError(`invalid KEM key`, { cause });
	}

	const ephemeral = await crypto.subtle.generateKey(ECDH_P256, true, ['deriveBits']);
	const enc = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
	const dh = new Uint8Array(
		await crypto.subtle.deriveBits({ name: 'ECDH', public: recipientPubKey }, ephemeral.privateKey, 256),
	);

	const secret = await deriveSharedSecret(dh, enc, pkRm);
	const keyShare = uncompressedP256ToDidKey(enc);

	return { keyShare, secret };
};

/**
 * repo host side: derives the same 32-byte MAC shared secret from the syncer's ephemeral `keyShare` using the
 * author's `#atproto_kem` private key.
 *
 * @param recipientPrivateKey author's P-256 ECDH `CryptoKey` or raw 32-byte private scalar
 * @param senderKeyShare syncer's ephemeral P-256 `did:key` from `Accept-Signature` `keyid`
 * @param recipientKemDidKey optional author `#atproto_kem` `did:key`; required if `recipientPrivateKey` is a
 *   non-extractable `CryptoKey`
 * @returns 32-byte MAC shared secret, or a `SpaceKemError`
 */
export const decapsulateSpaceMacKey = async (
	recipientPrivateKey: CryptoKey | Uint8Array,
	senderKeyShare: string,
	recipientKemDidKey?: string,
): Promise<Result<Uint8Array<ArrayBuffer>, SpaceKemError>> => {
	try {
		const enc = p256DidKeyToUncompressed(senderKeyShare);
		const senderPubKey = await crypto.subtle.importKey('raw', enc, ECDH_P256, false, []);

		let privKey: CryptoKey;
		if (recipientPrivateKey instanceof Uint8Array) {
			if (recipientPrivateKey.length !== 32) {
				return { ok: false, error: new SpaceKemError(`recipient private key must be 32 bytes`) };
			}
			const pkcs8 = concat([PKCS8_P256_PREFIX, recipientPrivateKey]);
			privKey = await crypto.subtle.importKey('pkcs8', pkcs8, ECDH_P256, recipientKemDidKey === undefined, [
				'deriveBits',
			]);
		} else {
			privKey = recipientPrivateKey;
		}

		const pkRm =
			recipientKemDidKey !== undefined
				? p256DidKeyToUncompressed(recipientKemDidKey)
				: await extractUncompressedFromPrivateKey(privKey);

		const dh = new Uint8Array(
			await crypto.subtle.deriveBits({ name: 'ECDH', public: senderPubKey }, privKey, 256),
		);

		const secret = await deriveSharedSecret(dh, enc, pkRm);
		return { ok: true, value: secret };
	} catch (cause) {
		return {
			ok: false,
			error:
				cause instanceof SpaceKemError
					? cause
					: new SpaceKemError(`failed to decapsulate KEM key`, { cause }),
		};
	}
};
