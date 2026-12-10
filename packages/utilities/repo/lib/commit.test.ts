import * as CBOR from '@atcute/cbor';
import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';

import { describe, expect, it } from 'vitest';

import { decodeCommit, encodeCommit, signCommit, verifyCommitSignature } from './commit.ts';
import { CommitVerificationError } from './errors.ts';
import { EMPTY_NODE_CID } from './mst/node.ts';
import type { UnsignedCommit } from './types.ts';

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

		expect(await verifyCommitSignature(decoded, keypair)).toBe(true);

		// tampered commit fails signature verification
		expect(await verifyCommitSignature({ ...decoded, rev: '3l5q5fjentc2e' }, keypair)).toBe(false);

		// wrong key fails signature verification
		const otherKey = await createKey();
		expect(await verifyCommitSignature(decoded, otherKey)).toBe(false);
	});

	it('throws CommitVerificationError when decoding invalid commit bytes', () => {
		expect(() => decodeCommit(CBOR.encode({ hello: 'not a commit' }))).toThrow(CommitVerificationError);
		expect(() => decodeCommit(CBOR.encode({ version: 2, did: 'did:plc:test' }))).toThrow(
			CommitVerificationError,
		);
	});
});
