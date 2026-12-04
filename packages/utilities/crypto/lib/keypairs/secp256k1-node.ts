// oxlint-disable no-useless-spread

import {
	type KeyObject,
	createPrivateKey,
	createPublicKey,
	generateKeyPair as generateKeyPairCb,
	sign,
	verify,
} from 'node:crypto';
import { promisify } from 'node:util';

import { toBase16 } from '@atcute/multibase';

import type { DidKeyString, PrivateKey, PrivateKeyExportable, PublicKey, VerifyOptions } from '../types.ts';
import {
	SECP256K1_CURVE_ORDER,
	assertType,
	assertUnreachable,
	compressPoint,
	extractEcPrivateScalar,
	isCompressedPoint,
	isSignatureNormalized,
	isUncompressedPoint,
	isValidPrivateScalar,
	normalizeSignature,
	toMultikey,
} from '../utils.ts';

// Reference: https://atproto.com/specs/cryptography#public-key-encoding
export const SECP256K1_PUBLIC_PREFIX = Uint8Array.from([0xe7, 0x01]);
export const SECP256K1_PRIVATE_PREFIX = Uint8Array.from([0x81, 0x26]);

const generateKeyPair = /*#__PURE__*/ promisify(generateKeyPairCb);

// `Buffer` methods like `subarray` return `Buffer`, and reading `.buffer` alone would drop its offset
// into the (possibly pooled) backing store.
const toUint8Array = (buffer: Buffer<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
	return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
};

// @types/node@26 dropped `KeyObject` from `createPublicKey`'s accepted inputs, but passing a private
// key to derive its public counterpart is still supported at runtime.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const derivePublicKey = createPublicKey as unknown as (privateKey: KeyObject) => KeyObject;

const ASN1_ALGORITHM_IDENTIFIER = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x10], // AlgorithmIdentifier
	/**/ ...[/* OID */ 0x06, /* len */ 0x07], // {iso(1) member-body(2) us(840) ansi-x962(10045) keyType(2) ecPublicKey(1)} -- https://datatracker.ietf.org/doc/html/rfc5753#section-7.1.2
	/******/ ...[/* 1.2.840.10045.2.1 (ecPublicKey) */ 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01],
	/**/ ...[/* OID */ 0x06, /* len */ 0x05], // {iso(1) identified-organization(3) certicom(132) curve(0) ansip256k1(10)} -- SEC 2, ver. 2.0, § A.2 https://www.secg.org/sec2-v2.pdf
	/******/ ...[/* 1.3.132.0.10 (ansip256k1) */ 0x2b, 0x81, 0x04, 0x00, 0x0a],
]);

// @see p256-web.ts
/** @internal */
export const PKCS8_PRIVATE_KEY_PREFIX = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x3e], // PrivateKeyInfo
	/**/ ...[/* INT */ 0x02, /* len */ 0x01, /* 0 */ 0x00], // Version
	/**/ ...ASN1_ALGORITHM_IDENTIFIER, // AlgorithmIdentifier
	/**/ ...[/* OCT_STR */ 0x04, /* len */ 0x27], // PrivateKey
	/******/ ...[/* SEQ */ 0x30, /* len */ 0x25],
	/**********/ ...[/* INT */ 0x02, /* len */ 0x01, /* 1 */ 0x01],
	/**********/ ...[/* OCT_STR */ 0x04, /* len: 32 */ 0x20 /* ... */],
]);

const SPKI_COMPRESSED_PREFIX = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x36], // SubjectPublicKeyInfo
	/**/ ...ASN1_ALGORITHM_IDENTIFIER, // AlgorithmIdentifier
	/**/ ...[/* BIT_STR */ 0x03, /* len: 34 */ 0x22, /* unused */ 0x00 /* ... */], // PublicKey
]);

const SPKI_UNCOMPRESSED_PREFIX = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x56], // SubjectPublicKeyInfo
	/**/ ...ASN1_ALGORITHM_IDENTIFIER, // AlgorithmIdentifier
	/**/ ...[/* BIT_STR */ 0x03, /* len: 66 */ 0x42, /* unused */ 0x00 /* ... */], // PublicKey
]);

const importPublicKey = (publicKeyBytes: Uint8Array): KeyObject => {
	let prefix: Uint8Array;
	if (isCompressedPoint(publicKeyBytes) && publicKeyBytes.length === 33) {
		prefix = SPKI_COMPRESSED_PREFIX;
	} else if (isUncompressedPoint(publicKeyBytes) && publicKeyBytes.length === 65) {
		prefix = SPKI_UNCOMPRESSED_PREFIX;
	} else {
		assertType(false, `invalid secp256k1 public key`);
	}

	const spki = new Uint8Array(prefix.length + publicKeyBytes.length);
	spki.set(prefix, 0);
	spki.set(publicKeyBytes, prefix.length);

	return createPublicKey({
		key: spki,
		format: 'der',
		type: 'spki',
	});
};

const importKeypair = (
	privateKeyBytes: Uint8Array,
	publicKeyBytes?: Uint8Array,
): { privateKey: KeyObject; publicKey: KeyObject } => {
	assertType(isValidPrivateScalar(privateKeyBytes, SECP256K1_CURVE_ORDER), `invalid secp256k1 private key`);

	// allocate an explicit ArrayBuffer so V8 doesn't inline the 64-byte TypedArray on-heap (which
	// would leave an unzeroed copy behind when materialized for C++), and wipe it after import
	const pkcs8 = new Uint8Array(new ArrayBuffer(PKCS8_PRIVATE_KEY_PREFIX.length + 32));
	pkcs8.set(PKCS8_PRIVATE_KEY_PREFIX, 0);
	pkcs8.set(privateKeyBytes, PKCS8_PRIVATE_KEY_PREFIX.length);

	let privateKey: KeyObject;
	try {
		privateKey = createPrivateKey({
			key: pkcs8,
			format: 'der',
			type: 'pkcs8',
		});
	} finally {
		pkcs8.fill(0);
	}

	const publicKey = derivePublicKey(privateKey);

	if (publicKeyBytes) {
		const expected = importPublicKey(publicKeyBytes);
		assertType(publicKey.equals(expected), `private and public keys are not related to each other`);
	}

	return { privateKey, publicKey };
};

class NodeSecp256k1PublicKey implements PublicKey {
	readonly type = 'secp256k1';
	readonly jwtAlg = 'ES256K';

	/** @internal */
	protected _publicKey: KeyObject;

	/** @internal */
	protected constructor(publicKey: KeyObject) {
		this._publicKey = publicKey;
	}

	static async importRaw(publicKeyBytes: Uint8Array): Promise<NodeSecp256k1PublicKey> {
		const publicKey = importPublicKey(publicKeyBytes);

		return new NodeSecp256k1PublicKey(publicKey);
	}

	async verify(sig: Uint8Array, data: Uint8Array, options?: VerifyOptions): Promise<boolean> {
		if (sig.length !== 64) {
			// invalid signature: must be exactly 64 bytes
			return false;
		}

		if (!options?.allowMalleableSig && !isSignatureNormalized(sig, SECP256K1_CURVE_ORDER)) {
			// Invalid signature: not low-S normalized
			return false;
		}

		return verify('SHA256', data, { key: this._publicKey, dsaEncoding: 'ieee-p1363' }, sig);
	}

	exportPublicKey(format: 'did'): Promise<DidKeyString>;
	exportPublicKey(format: 'jwk'): Promise<JsonWebKey>;
	exportPublicKey(format: 'multikey'): Promise<string>;
	exportPublicKey(format: 'raw'): Promise<Uint8Array<ArrayBuffer>>;
	exportPublicKey(format: 'rawHex'): Promise<string>;
	async exportPublicKey(
		format: 'did' | 'jwk' | 'multikey' | 'raw' | 'rawHex',
	): Promise<JsonWebKey | Uint8Array<ArrayBuffer> | string> {
		const publicKey = this._publicKey;

		if (format === 'jwk') {
			return {
				...publicKey.export({ format: 'jwk' }),
				alg: 'ES256K',
				key_ops: ['verify'],
			};
		}

		const publicKeySpki = toUint8Array(publicKey.export({ format: 'der', type: 'spki' }));
		// both compressed and uncompressed SPKI headers are 23 bytes long
		const rawPublicKey = publicKeySpki.subarray(SPKI_COMPRESSED_PREFIX.length);

		// OpenSSL preserves the key's point conversion form, so keys imported from compressed SPKI
		// export back as a compressed 33-byte point while derived/generated keys export uncompressed.
		const publicKeyBytes = isCompressedPoint(rawPublicKey)
			? rawPublicKey.slice()
			: compressPoint(rawPublicKey);

		switch (format) {
			case 'did': {
				return `did:key:${toMultikey(SECP256K1_PUBLIC_PREFIX, publicKeyBytes)}`;
			}
			case 'multikey': {
				return toMultikey(SECP256K1_PUBLIC_PREFIX, publicKeyBytes);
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

class NodeSecp256k1PrivateKey extends NodeSecp256k1PublicKey implements PrivateKey {
	/** @internal */
	protected _privateKey: KeyObject;

	/** @internal */
	protected constructor(privateKey: KeyObject, publicKey: KeyObject) {
		super(publicKey);
		this._privateKey = privateKey;
	}

	static override async importRaw(
		privateKeyBytes: Uint8Array,
		publicKeyBytes?: Uint8Array,
	): Promise<NodeSecp256k1PrivateKey> {
		const { privateKey, publicKey } = importKeypair(privateKeyBytes, publicKeyBytes);

		return new NodeSecp256k1PrivateKey(privateKey, publicKey);
	}

	async sign(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
		const sig = sign('SHA256', data, { key: this._privateKey, dsaEncoding: 'ieee-p1363' });

		return normalizeSignature(new Uint8Array(sig), SECP256K1_CURVE_ORDER);
	}
}

class NodeSecp256k1PrivateKeyExportable extends NodeSecp256k1PrivateKey implements PrivateKeyExportable {
	static async createKeypair(): Promise<NodeSecp256k1PrivateKeyExportable> {
		const keypair = await generateKeyPair('ec', { namedCurve: 'secp256k1' });
		return new NodeSecp256k1PrivateKeyExportable(keypair.privateKey, keypair.publicKey);
	}

	static override async importRaw(
		privateKeyBytes: Uint8Array,
		publicKeyBytes?: Uint8Array,
	): Promise<NodeSecp256k1PrivateKeyExportable> {
		const { privateKey, publicKey } = importKeypair(privateKeyBytes, publicKeyBytes);

		return new NodeSecp256k1PrivateKeyExportable(privateKey, publicKey);
	}

	exportPrivateKey(format: 'jwk'): Promise<JsonWebKey>;
	exportPrivateKey(format: 'multikey'): Promise<string>;
	exportPrivateKey(format: 'raw'): Promise<Uint8Array<ArrayBuffer>>;
	exportPrivateKey(format: 'rawHex'): Promise<string>;
	async exportPrivateKey(
		format: 'raw' | 'rawHex' | 'multikey' | 'jwk',
	): Promise<Uint8Array<ArrayBuffer> | string | JsonWebKey> {
		const privateKey = this._privateKey;

		if (format === 'jwk') {
			return {
				...privateKey.export({ format: 'jwk' }),
				alg: 'ES256K',
				key_ops: ['sign'],
			};
		}

		const privateKeyPkcs8 = toUint8Array(privateKey.export({ format: 'der', type: 'pkcs8' }));

		try {
			const privateKeyBytes = extractEcPrivateScalar(privateKeyPkcs8, 32);

			switch (format) {
				case 'multikey': {
					return toMultikey(SECP256K1_PRIVATE_PREFIX, privateKeyBytes);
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

export {
	NodeSecp256k1PrivateKey as Secp256k1PrivateKey,
	NodeSecp256k1PrivateKeyExportable as Secp256k1PrivateKeyExportable,
	NodeSecp256k1PublicKey as Secp256k1PublicKey,
};
