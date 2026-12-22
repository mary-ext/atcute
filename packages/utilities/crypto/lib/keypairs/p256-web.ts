// oxlint-disable no-useless-spread

import { toBase16 } from '@atcute/multibase';
import { concat } from '@atcute/uint8array';

import type { DidKeyString, PrivateKey, PrivateKeyExportable, PublicKey, VerifyOptions } from '../types.ts';
import { uncompressP256Point } from '../utils-p256.ts';
import {
	P256_CURVE_ORDER,
	assertType,
	assertUnreachable,
	checkKeypairRelationship,
	compressPoint,
	deriveEcPublicKeyFromPrivateKey,
	extractEcPrivateScalar,
	isCompressedPoint,
	isSignatureNormalized,
	isUncompressedPoint,
	isValidPrivateScalar,
	normalizeSignature,
	toMultikey,
} from '../utils.ts';

// Reference: https://atproto.com/specs/cryptography#public-key-encoding
export const P256_PUBLIC_PREFIX = Uint8Array.from([0x80, 0x24]);
export const P256_PRIVATE_PREFIX = Uint8Array.from([0x86, 0x26]);

const ECDSA_ALG: EcdsaParams & EcKeyImportParams = {
	name: 'ECDSA',
	namedCurve: 'P-256',
	hash: 'SHA-256',
} as const;

// importing raw compressed EC points is supported on Chromium, Firefox 146+, Node, Bun, and Deno,
// while WebKit still rejects it (and SPKI compressed import isn't safe to rely on either: Firefox
// only added it in 146, WebKitGTK's GCrypt backend rejects it, and Safari < 18.2 / macOS 13
// silently drops the parity byte). `undefined` means we haven't probed yet — the first compressed
// import tries `raw` directly and caches the result.
let IS_COMPRESSED_POINT_SUPPORTED: boolean | undefined;

const importPublicKey = async (
	publicKeyBytes: Uint8Array,
	extractable: boolean,
	usages: KeyUsage[],
): Promise<CryptoKey> => {
	const isCompressed = isCompressedPoint(publicKeyBytes) && publicKeyBytes.length === 33;
	const isUncompressed = isUncompressedPoint(publicKeyBytes) && publicKeyBytes.length === 65;

	// some implementations also take hybrid points (0x06 / 0x07)
	assertType(isCompressed || isUncompressed, `invalid p256 public key`);

	if (IS_COMPRESSED_POINT_SUPPORTED === true || isUncompressed) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		return crypto.subtle.importKey('raw', publicKeyBytes as BufferSource, ECDSA_ALG, extractable, usages);
	}

	if (IS_COMPRESSED_POINT_SUPPORTED === false) {
		return crypto.subtle.importKey(
			'raw',
			uncompressP256Point(publicKeyBytes),
			ECDSA_ALG,
			extractable,
			usages,
		);
	}

	try {
		const key = await crypto.subtle.importKey(
			'raw',
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion
			publicKeyBytes as BufferSource,
			ECDSA_ALG,
			extractable,
			usages,
		);

		IS_COMPRESSED_POINT_SUPPORTED = true;
		return key;
	} catch {
		const key = await crypto.subtle.importKey(
			'raw',
			uncompressP256Point(publicKeyBytes),
			ECDSA_ALG,
			extractable,
			usages,
		);

		IS_COMPRESSED_POINT_SUPPORTED = false;
		return key;
	}
};

const ASN1_ALGORITHM_IDENTIFIER = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x13], // AlgorithmIdentifier
	/**/ ...[/* OID */ 0x06, /* len */ 0x07], // {iso(1) member-body(2) us(840) ansi-x962(10045) keyType(2) ecPublicKey(1)} -- https://datatracker.ietf.org/doc/html/rfc5753#section-7.1.2
	/******/ ...[/* 1.2.840.10045.2.1 (ecPublicKey) */ 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01],
	/**/ ...[/* OID */ 0x06, /* len */ 0x08], // {iso(1) member-body(2) us(840) ansi-x962(10045) curves(3) prime(1) prime256v1(7)} -- https://datatracker.ietf.org/doc/html/rfc5480#section-2.1.1.1
	/******/ ...[/* 1.2.840.10045.3.1.7 (prime256v1) */ 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07],
]);

// This is a hack, to convert a raw private key to a PKCS#8 wrapped key.
// Reference: [1] RFC 5958 Asymmetric Key Packages, § 2. Asymmetric Key Package CMS Content Type https://datatracker.ietf.org/doc/html/rfc5958#section-2
// A raw private key can trivially be wrapped in a dummy PKCS#8 container (aka OneAsymmetricKey) without any extra information.
// The algorithm identifier has been hardcoded to Elliptic Curve Cryptography, ECC curve name prime256v1.
// See also: https://lapo.it/asn1js/#MEECAQAwEwYHKoZIzj0CAQYIKoZIzj0DAQcEJzAlAgEBBCAf4zlQxfRhEkrpksK9_fHHOxYV9XG9Vn5g0Zqh9IzfQg
//
// FYI: has been written like this for readability, minified properly by esbuild.
// https://esbuild.github.io/try/#dAAwLjI0LjIALS1taW5pZnkAY29uc3QgdGVzdCA9IG5ldyBVaW50OEFycmF5KFsgLi4uWzAsIDFdLCAuLi5bMiwgM11dKQ
const PKCS8_PRIVATE_KEY_PREFIX = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x41], // PrivateKeyInfo
	/**/ ...[/* INT */ 0x02, /* len */ 0x01, /* 0 */ 0x00], // Version
	/**/ ...ASN1_ALGORITHM_IDENTIFIER, // AlgorithmIdentifier
	/**/ ...[/* OCT_STR */ 0x04, /* len */ 0x27], // PrivateKey
	/******/ ...[/* SEQ */ 0x30, /* len */ 0x25],
	/**********/ ...[/* INT */ 0x02, /* len */ 0x01, /* 1 */ 0x01],
	/**********/ ...[/* OCT_STR */ 0x04, /* len: 32 */ 0x20 /* ... */],
]);

const wrapPrivateKey = (privateKeyBytes: Uint8Array): Uint8Array<ArrayBuffer> => {
	// the prefix assumes 32 bytes, and some implementations ignore trailing ones
	assertType(isValidPrivateScalar(privateKeyBytes, P256_CURVE_ORDER), `invalid p256 private key`);

	return concat([PKCS8_PRIVATE_KEY_PREFIX, privateKeyBytes]);
};

export class P256PublicKey implements PublicKey {
	readonly type = 'p256';
	readonly jwtAlg = 'ES256';

	/** @internal */
	protected _publicKey: CryptoKey;

	/** @internal */
	protected constructor(publicKey: CryptoKey) {
		this._publicKey = publicKey;
	}

	static async importRaw(publicKeyBytes: Uint8Array): Promise<P256PublicKey> {
		const imported = await importPublicKey(publicKeyBytes, true, ['verify']);
		return new P256PublicKey(imported);
	}

	async verify(sig: Uint8Array, data: Uint8Array, options?: VerifyOptions): Promise<boolean> {
		if (sig.length !== 64) {
			// Invalid signature: must be exactly 64 bits
			return false;
		}

		if (!options?.allowMalleableSig && !isSignatureNormalized(sig, P256_CURVE_ORDER)) {
			// Invalid signature: not low-S normalized
			return false;
		}

		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		return await crypto.subtle.verify(ECDSA_ALG, this._publicKey, sig as BufferSource, data as BufferSource);
	}

	exportPublicKey(format: 'did'): Promise<DidKeyString>;
	exportPublicKey(format: 'jwk'): Promise<JsonWebKey>;
	exportPublicKey(format: 'multikey'): Promise<string>;
	exportPublicKey(format: 'raw'): Promise<Uint8Array<ArrayBuffer>>;
	exportPublicKey(format: 'rawHex'): Promise<string>;
	async exportPublicKey(
		format: 'did' | 'jwk' | 'multikey' | 'raw' | 'rawHex',
	): Promise<JsonWebKey | Uint8Array<ArrayBuffer> | string> {
		if (format === 'jwk') {
			return await crypto.subtle.exportKey('jwk', this._publicKey);
		}

		const buffer = await crypto.subtle.exportKey('raw', this._publicKey);

		// WebCrypto spits out the uncompressed EC point: https://www.w3.org/TR/WebCryptoAPI/#ecdsa-operations:~:text=using%20the%20uncompressed%20format
		// We need to compress it according to the ATProto Cryptography specification.
		// https://atproto.com/specs/cryptography#public-key-encoding, 1st point.
		const publicKeyBytes = compressPoint(new Uint8Array(buffer));

		switch (format) {
			case 'did': {
				return `did:key:${toMultikey(P256_PUBLIC_PREFIX, publicKeyBytes)}`;
			}
			case 'multikey': {
				return toMultikey(P256_PUBLIC_PREFIX, publicKeyBytes);
			}
			case 'raw': {
				return publicKeyBytes;
			}
			case 'rawHex': {
				return toBase16(publicKeyBytes);
			}
		}

		assertUnreachable(format, `unknown "${format}" export format`);
	}
}

export class P256PrivateKey extends P256PublicKey implements PrivateKey {
	/** @internal */
	protected _privateKey: CryptoKey;

	/** @internal */
	protected constructor(privateKey: CryptoKey, publicKey: CryptoKey) {
		super(publicKey);
		this._privateKey = privateKey;
	}

	static override async importRaw(
		privateKeyBytes: Uint8Array,
		publicKeyBytes?: Uint8Array,
	): Promise<P256PrivateKey> {
		const pkcs8 = wrapPrivateKey(privateKeyBytes);

		let privateKey: CryptoKey;
		let publicKey: CryptoKey;

		if (publicKeyBytes) {
			try {
				[privateKey, publicKey] = await Promise.all([
					crypto.subtle.importKey('pkcs8', pkcs8, ECDSA_ALG, false, ['sign']),
					importPublicKey(publicKeyBytes, true, ['verify']),
				]);
			} finally {
				pkcs8.fill(0);
			}
		} else {
			let extractable: CryptoKey;
			try {
				[privateKey, extractable] = await Promise.all([
					crypto.subtle.importKey('pkcs8', pkcs8, ECDSA_ALG, false, ['sign']),
					crypto.subtle.importKey('pkcs8', pkcs8, ECDSA_ALG, true, ['sign']),
				]);
			} finally {
				pkcs8.fill(0);
			}

			publicKey = await deriveEcPublicKeyFromPrivateKey(extractable, ['verify']);
		}

		const keypair = new P256PrivateKey(privateKey, publicKey);

		if (publicKeyBytes) {
			await checkKeypairRelationship(keypair);
		}

		return keypair;
	}

	async sign(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		const sig = await crypto.subtle.sign(ECDSA_ALG, this._privateKey, data as BufferSource);
		return normalizeSignature(new Uint8Array(sig), P256_CURVE_ORDER);
	}
}

export class P256PrivateKeyExportable extends P256PrivateKey implements PrivateKeyExportable {
	static async createKeypair(): Promise<P256PrivateKeyExportable> {
		const keypair = await crypto.subtle.generateKey(ECDSA_ALG, true, ['sign', 'verify']);
		return new P256PrivateKeyExportable(keypair.privateKey, keypair.publicKey);
	}

	static override async importRaw(
		privateKeyBytes: Uint8Array,
		publicKeyBytes?: Uint8Array,
	): Promise<P256PrivateKeyExportable> {
		const pkcs8 = wrapPrivateKey(privateKeyBytes);

		let privateKey: CryptoKey;
		let publicKey: CryptoKey;

		if (publicKeyBytes) {
			try {
				// always import as extractable for exportable keys
				[privateKey, publicKey] = await Promise.all([
					crypto.subtle.importKey('pkcs8', pkcs8, ECDSA_ALG, true, ['sign']),
					importPublicKey(publicKeyBytes, true, ['verify']),
				]);
			} finally {
				pkcs8.fill(0);
			}
		} else {
			try {
				// always import as extractable for exportable keys
				privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, ECDSA_ALG, true, ['sign']);
			} finally {
				pkcs8.fill(0);
			}

			publicKey = await deriveEcPublicKeyFromPrivateKey(privateKey, ['verify']);
		}

		const keypair = new P256PrivateKeyExportable(privateKey, publicKey);

		if (publicKeyBytes) {
			await checkKeypairRelationship(keypair);
		}

		return keypair;
	}

	exportPrivateKey(format: 'jwk'): Promise<JsonWebKey>;
	exportPrivateKey(format: 'multikey'): Promise<string>;
	exportPrivateKey(format: 'raw'): Promise<Uint8Array<ArrayBuffer>>;
	exportPrivateKey(format: 'rawHex'): Promise<string>;
	async exportPrivateKey(
		format: 'jwk' | 'multikey' | 'raw' | 'rawHex',
	): Promise<JsonWebKey | Uint8Array<ArrayBuffer> | string> {
		if (format === 'jwk') {
			return await crypto.subtle.exportKey('jwk', this._privateKey);
		}

		const privateKeyPkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', this._privateKey));

		try {
			const privateKeyBytes = extractEcPrivateScalar(privateKeyPkcs8, 32);

			switch (format) {
				case 'multikey': {
					return toMultikey(P256_PRIVATE_PREFIX, privateKeyBytes);
				}
				case 'raw': {
					return privateKeyBytes.slice();
				}
				case 'rawHex': {
					return toBase16(privateKeyBytes);
				}
			}

			assertUnreachable(format, `unknown "${format}" export format`);
		} finally {
			privateKeyPkcs8.fill(0);
		}
	}
}
