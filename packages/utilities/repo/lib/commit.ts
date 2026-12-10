import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import type { VerifyOptions } from '@atcute/crypto';

import { CommitVerificationError } from './errors.ts';
import { type Commit, type UnsignedCommit, isCommit } from './types.ts';

export { type Commit, type UnsignedCommit, isCommit };

/** signer capable of producing commit signatures */
export interface CommitSigner {
	/**
	 * produces a raw signature over the provided bytes
	 *
	 * @param data DAG-CBOR-encoded unsigned commit bytes
	 * @returns raw signature bytes
	 */
	sign(data: Uint8Array): Promise<Uint8Array>;
}

/** verifier capable of checking commit signatures */
export interface CommitVerifier {
	/**
	 * verifies a raw signature over the provided bytes
	 *
	 * @param sig raw signature bytes
	 * @param data DAG-CBOR-encoded unsigned commit bytes
	 * @param options optional signature verification options
	 * @returns true if the signature is valid, false otherwise
	 */
	verify(sig: Uint8Array, data: Uint8Array, options?: VerifyOptions): Promise<boolean>;
}

/** encoded commit block bytes and its DAG-CBOR CID */
export interface EncodedCommit {
	/** CID link of the encoded commit */
	cid: CidLink;
	/** DAG-CBOR-encoded commit bytes */
	bytes: Uint8Array<ArrayBuffer>;
}

/**
 * encodes a signed v3 commit to DAG-CBOR and computes its CID
 *
 * @param commit signed commit object
 * @returns the commit's CID link and encoded bytes
 */
export const encodeCommit = (commit: Commit): EncodedCommit => {
	const bytes = CBOR.encode(commit);
	const cid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytes));

	return { cid, bytes };
};

/**
 * decodes and validates a signed v3 commit from DAG-CBOR bytes
 *
 * @param bytes DAG-CBOR-encoded commit bytes
 * @returns decoded signed commit object
 * @throws {CommitVerificationError} if the bytes do not decode to a valid v3 commit
 */
export const decodeCommit = (bytes: Uint8Array): Commit => {
	const value = CBOR.decode(bytes);
	if (!isCommit(value)) {
		throw new CommitVerificationError(`expected signed v3 commit block`);
	}

	return value;
};

/**
 * signs an unsigned v3 commit using the provided signer
 *
 * @param unsigned unsigned commit fields
 * @param signer private key or custom signer
 * @returns signed commit object
 */
export const signCommit = async (unsigned: UnsignedCommit, signer: CommitSigner): Promise<Commit> => {
	const clean: UnsignedCommit = {
		version: unsigned.version,
		did: unsigned.did,
		data: unsigned.data,
		rev: unsigned.rev,
		prev: unsigned.prev,
	};

	const data = CBOR.encode(clean);
	const sig = await signer.sign(data);

	return {
		...clean,
		sig: CBOR.toBytes(sig),
	};
};

/**
 * verifies a signed commit's signature against a public key
 *
 * @param commit signed commit object
 * @param publicKey public key verifier
 * @param options optional signature verification options
 * @returns true if the signature is valid, false otherwise
 */
export const verifyCommitSignature = async (
	commit: Commit,
	publicKey: CommitVerifier,
	options?: VerifyOptions,
): Promise<boolean> => {
	const { sig, ...unsigned } = commit;
	const data = CBOR.encode(unsigned);

	return await publicKey.verify(CBOR.fromBytes(sig), data, options);
};
