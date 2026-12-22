import { toBase58Btc } from '@atcute/multibase';
import { concat } from '@atcute/uint8array';

import { p256 } from '@noble/curves/nist.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';

import {
	getPublicKeyFromDidController,
	parseDidKey,
	parsePrivateMultikey,
	parsePublicMultikey,
} from './multibase.ts';

const P256_KEY = p256.getPublicKey(new Uint8Array(32).fill(1));
const SECP256K1_KEY = secp256k1.getPublicKey(new Uint8Array(32).fill(1));

const multikey = (prefix: number[], bytes: Uint8Array): string => {
	return `z${toBase58Btc(concat([Uint8Array.from(prefix), bytes]))}`;
};

describe('getPublicKeyFromDidController', () => {
	it.each([
		['Multikey', multikey([0x80, 0x24], P256_KEY), 'p256', 'ES256', P256_KEY],
		['Multikey', multikey([0xe7, 0x01], SECP256K1_KEY), 'secp256k1', 'ES256K', SECP256K1_KEY],
		// the older suites hold bare keys, without a prefix
		['EcdsaSecp256r1VerificationKey2019', multikey([], P256_KEY), 'p256', 'ES256', P256_KEY],
		['EcdsaSecp256k1VerificationKey2019', multikey([], SECP256K1_KEY), 'secp256k1', 'ES256K', SECP256K1_KEY],
	])('reads a %s of %s', (type, publicKeyMultibase, keyType, jwtAlg, publicKeyBytes) => {
		expect(getPublicKeyFromDidController({ type, publicKeyMultibase })).toEqual({
			type: keyType,
			jwtAlg,
			publicKeyBytes,
		});
	});

	it('rejects other verification methods', () => {
		expect(() =>
			getPublicKeyFromDidController({
				type: 'Ed25519VerificationKey2020',
				publicKeyMultibase: multikey([], P256_KEY),
			}),
		).toThrow(/unsupported controller type/);
	});
});

describe.each([
	['parsePublicMultikey', parsePublicMultikey],
	['parsePrivateMultikey', parsePrivateMultikey],
	['parseDidKey', (key: string) => parseDidKey(`did:key:${key}`)],
])('%s', (_name, parse) => {
	it.each([
		['an empty string', '', /not a (multibase|did:key)/],
		['another multibase encoding', 'mAAAA', /not a multibase/],
		['characters outside of base58', 'z0OIl', /invalid string/],
		['only a prefix', multikey([0x80, 0x24], new Uint8Array(0)), /too short|not a did:key/],
		['an Ed25519 key', multikey([0xed, 0x01], new Uint8Array(32)), /unsupported key type \(0xed01\)/],
	])('rejects %s', (_case, key, error) => {
		expect(() => parse(key)).toThrow(error);
	});
});

it('tells public and private keys apart', () => {
	expect(() => parsePrivateMultikey(multikey([0x80, 0x24], P256_KEY))).toThrow(/unsupported key type/);
	expect(() => parsePublicMultikey(multikey([0x86, 0x26], new Uint8Array(32).fill(1)))).toThrow(
		/unsupported key type/,
	);
});

it('rejects DIDs which are not a did:key', () => {
	expect(() => parseDidKey('did:plc:ia76kvnndjutgedggx2ibrem')).toThrow(/not a did:key/);
});
