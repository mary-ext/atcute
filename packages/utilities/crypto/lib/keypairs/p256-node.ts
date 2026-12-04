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
	P256_CURVE_ORDER,
	assertType,
	assertUnreachable,
	compressPoint,
	extractEcPrivateScalar,
	isCompressedPoint,
	isSignatureNormalized,
	isUncompressedPoint,
	normalizeSignature,
	toMultikey,
} from '../utils.ts';

// Reference: https://atproto.com/specs/cryptography#public-key-encoding
export const P256_PUBLIC_PREFIX = Uint8Array.from([0x80, 0x24]);
export const P256_PRIVATE_PREFIX = Uint8Array.from([0x86, 0x26]);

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
	...[/* SEQ */ 0x30, /* len */ 0x13], // AlgorithmIdentifier
	/**/ ...[/* OID */ 0x06, /* len */ 0x07], // {iso(1) member-body(2) us(840) ansi-x962(10045) keyType(2) ecPublicKey(1)} -- https://datatracker.ietf.org/doc/html/rfc5753#section-7.1.2
	/******/ ...[/* 1.2.840.10045.2.1 (ecPublicKey) */ 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01],
	/**/ ...[/* OID */ 0x06, /* len */ 0x08], // {iso(1) member-body(2) us(840) ansi-x962(10045) curves(3) prime(1) prime256v1(7)} -- https://datatracker.ietf.org/doc/html/rfc5480#section-2.1.1.1
	/******/ ...[/* 1.2.840.10045.3.1.7 (prime256v1) */ 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07],
]);

// @see p256-web.ts
const PKCS8_PRIVATE_KEY_PREFIX = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x41], // PrivateKeyInfo
	/**/ ...[/* INT */ 0x02, /* len */ 0x01, /* 0 */ 0x00], // Version
	/**/ ...ASN1_ALGORITHM_IDENTIFIER, // AlgorithmIdentifier
	/**/ ...[/* OCT_STR */ 0x04, /* len */ 0x27], // PrivateKey
	/******/ ...[/* SEQ */ 0x30, /* len */ 0x25],
	/**********/ ...[/* INT */ 0x02, /* len */ 0x01, /* 1 */ 0x01],
	/**********/ ...[/* OCT_STR */ 0x04, /* len: 32 */ 0x20 /* ... */],
]);

const SPKI_COMPRESSED_PREFIX = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x39], // SubjectPublicKeyInfo
	/**/ ...ASN1_ALGORITHM_IDENTIFIER, // AlgorithmIdentifier
	/**/ ...[/* BIT_STR */ 0x03, /* len: 34 */ 0x22, /* unused */ 0x00 /* ... */], // PublicKey
]);

const SPKI_UNCOMPRESSED_PREFIX = Uint8Array.from([
	...[/* SEQ */ 0x30, /* len */ 0x59], // SubjectPublicKeyInfo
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
		assertType(false, `invalid p256 public key`);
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

const isValidPrivateScalar = (scalar: Uint8Array, order: Uint8Array): boolean => {
	const len = order.length;
	if (scalar.length !== len) {
		return false;
	}

	let allZero = true;
	let lessThanOrder = false;

	for (let i = 0; i < len; i++) {
		const a = scalar[i]!;
		const b = order[i]!;

		if (a !== 0) {
			allZero = false;
		}
		if (!lessThanOrder && a !== b) {
			if (a > b) {
				return false;
			}
			lessThanOrder = true;
		}
	}

	return !allZero && lessThanOrder;
};

const importKeypair = (
	privateKeyBytes: Uint8Array,
	publicKeyBytes?: Uint8Array,
): { privateKey: KeyObject; publicKey: KeyObject } => {
	assertType(isValidPrivateScalar(privateKeyBytes, P256_CURVE_ORDER.order), `invalid p256 private key`);

	// use an unpooled buffer and wipe it after import so the DER-encoded scalar isn't left in
	// Node's shared Buffer pool slab
	const pkcs8 = new Uint8Array(PKCS8_PRIVATE_KEY_PREFIX.length + 32);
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

class NodeP256PublicKey implements PublicKey {
	readonly type = 'p256';
	readonly jwtAlg = 'ES256';

	/** @internal */
	protected _publicKey: KeyObject;

	/** @internal */
	protected constructor(publicKey: KeyObject) {
		this._publicKey = publicKey;
	}

	static async importRaw(publicKeyBytes: Uint8Array): Promise<NodeP256PublicKey> {
		const publicKey = importPublicKey(publicKeyBytes);

		return new NodeP256PublicKey(publicKey);
	}

	async verify(sig: Uint8Array, data: Uint8Array, options?: VerifyOptions): Promise<boolean> {
		if (sig.length !== 64) {
			// invalid signature: must be exactly 64 bytes
			return false;
		}

		if (!options?.allowMalleableSig && !isSignatureNormalized(sig, P256_CURVE_ORDER)) {
			// invalid signature: not low-S normalized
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
				ext: true,
				key_ops: ['verify'],
			};
		}

		const publicKeySpki = toUint8Array(publicKey.export({ format: 'der', type: 'spki' }));
		// both compressed and uncompressed SPKI headers are 26 bytes long
		const rawPublicKey = publicKeySpki.subarray(SPKI_COMPRESSED_PREFIX.length);

		// OpenSSL preserves the key's point conversion form, so keys imported from compressed SPKI
		// export back as a compressed 33-byte point while derived/generated keys export uncompressed.
		const publicKeyBytes = isCompressedPoint(rawPublicKey)
			? rawPublicKey.slice()
			: compressPoint(rawPublicKey);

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

class NodeP256PrivateKey extends NodeP256PublicKey implements PrivateKey {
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
	): Promise<NodeP256PrivateKey> {
		const { privateKey, publicKey } = importKeypair(privateKeyBytes, publicKeyBytes);

		return new NodeP256PrivateKey(privateKey, publicKey);
	}

	async sign(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
		const sig = sign('SHA256', data, { key: this._privateKey, dsaEncoding: 'ieee-p1363' });

		return normalizeSignature(new Uint8Array(sig), P256_CURVE_ORDER);
	}
}

class NodeP256PrivateKeyExportable extends NodeP256PrivateKey implements PrivateKeyExportable {
	static async createKeypair(): Promise<NodeP256PrivateKeyExportable> {
		const keypair = await generateKeyPair('ec', { namedCurve: 'prime256v1' });
		return new NodeP256PrivateKeyExportable(keypair.privateKey, keypair.publicKey);
	}

	static override async importRaw(
		privateKeyBytes: Uint8Array,
		publicKeyBytes?: Uint8Array,
	): Promise<NodeP256PrivateKeyExportable> {
		const { privateKey, publicKey } = importKeypair(privateKeyBytes, publicKeyBytes);

		return new NodeP256PrivateKeyExportable(privateKey, publicKey);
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
				ext: true,
				key_ops: ['sign'],
			};
		}

		const privateKeyPkcs8 = toUint8Array(privateKey.export({ format: 'der', type: 'pkcs8' }));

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

export {
	NodeP256PrivateKey as P256PrivateKey,
	NodeP256PrivateKeyExportable as P256PrivateKeyExportable,
	NodeP256PublicKey as P256PublicKey,
};
