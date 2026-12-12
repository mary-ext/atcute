import * as CBOR from '@atcute/cbor';
import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import { concat } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { decodeCommit, encodeCommit, signCommit, verifyCommitSignature } from './commit.ts';
import { CommitVerificationError } from './errors.ts';
import { EMPTY_NODE_CID } from './mst/node.ts';
import type { UnsignedCommit } from './types.ts';

const rawCborMap = (pairs: [string, Uint8Array][]): Uint8Array => {
	return concat([new Uint8Array([0xa0 | pairs.length]), ...pairs.flatMap(([k, v]) => [CBOR.encode(k), v])]);
};

describe('commit codec & signing', () => {
	it.each([
		{ name: 'P-256', createKey: () => P256PrivateKeyExportable.createKeypair() },
		{ name: 'secp256k1', createKey: () => Secp256k1PrivateKeyExportable.createKeypair() },
	])('signs, encodes, decodes, and verifies commits with $name', async ({ createKey }) => {
		const keypair = await createKey();
		const unsigned: UnsignedCommit = {
			version: 3,
			did: 'did:plc:testrepo123',
			data: EMPTY_NODE_CID,
			rev: '3l5q5fjentc2d',
			prev: null,
		};

		const signed = await signCommit(unsigned, keypair);
		const { cid, bytes } = encodeCommit(signed);
		const decoded = decodeCommit(bytes);

		expect(cid.$link).toMatch(/^bafyrei/);
		expect(decoded.version).toBe(3);
		expect(decoded.did).toBe(unsigned.did);
		expect(decoded.rev).toBe(unsigned.rev);
		expect(decoded.data.$link).toBe(EMPTY_NODE_CID.$link);
		expect(decoded.prev).toBeNull();

		await expect(verifyCommitSignature(decoded, keypair)).resolves.toBeUndefined();

		// tampered commit fails signature verification
		await expect(verifyCommitSignature({ ...decoded, rev: '3l5q5fjentc2e' }, keypair)).rejects.toThrow(
			CommitVerificationError,
		);

		// wrong key fails signature verification
		const otherKey = await createKey();
		await expect(verifyCommitSignature(decoded, otherKey)).rejects.toThrow(CommitVerificationError);
	});

	it('throws CommitVerificationError when decoding invalid commit bytes', () => {
		expect(() => decodeCommit(CBOR.encode({ hello: 'not a commit' }))).toThrow(CommitVerificationError);
		expect(() => decodeCommit(CBOR.encode({ version: 2, did: 'did:plc:test' }))).toThrow(
			CommitVerificationError,
		);
	});

	it('rejects plain CBOR maps masquerading as $link or $bytes in commits', () => {
		const fakeLink = rawCborMap([['$link', CBOR.encode(EMPTY_NODE_CID.$link)]]);
		const fakeBytes = rawCborMap([['$bytes', CBOR.encode('AAAA')]]);
		const realSig = CBOR.encode(CBOR.toBytes(new Uint8Array(64)));

		// fake $link map in `data`
		const badData = rawCborMap([
			['did', CBOR.encode('did:plc:testrepo123')],
			['rev', CBOR.encode('3l5q5fjentc2d')],
			['sig', realSig],
			['data', fakeLink],
			['prev', CBOR.encode(null)],
			['version', CBOR.encode(3)],
		]);
		expect(() => decodeCommit(badData)).toThrow(CommitVerificationError);

		// fake $link map in `prev`
		const badPrev = rawCborMap([
			['did', CBOR.encode('did:plc:testrepo123')],
			['rev', CBOR.encode('3l5q5fjentc2d')],
			['sig', realSig],
			['data', CBOR.encode(EMPTY_NODE_CID)],
			['prev', fakeLink],
			['version', CBOR.encode(3)],
		]);
		expect(() => decodeCommit(badPrev)).toThrow(CommitVerificationError);

		// fake $bytes map in `sig`
		const badSig = rawCborMap([
			['did', CBOR.encode('did:plc:testrepo123')],
			['rev', CBOR.encode('3l5q5fjentc2d')],
			['sig', fakeBytes],
			['data', CBOR.encode(EMPTY_NODE_CID)],
			['prev', CBOR.encode(null)],
			['version', CBOR.encode(3)],
		]);
		expect(() => decodeCommit(badSig)).toThrow(CommitVerificationError);
	});
});
