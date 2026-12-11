import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import type { VerifyOptions } from '@atcute/crypto';

import { CommitVerificationError } from './errors.ts';
import { type Commit, type UnsignedCommit, isCommit, isDecodedCommit } from './types.ts';

export { type Commit, type UnsignedCommit, isCommit };

/** signer for commit bytes */
export interface CommitSigner {
	/**
	 * signs encoded commit bytes
	 *
	 * @param data encoded unsigned commit bytes
	 * @returns signature bytes
	 */
	sign(data: Uint8Array): Promise<Uint8Array>;
}

/** verifier for commit signatures */
export interface CommitVerifier {
	/**
	 * verifies a commit signature
	 *
	 * @param sig signature bytes
	 * @param data encoded unsigned commit bytes
	 * @param options verification options
	 * @returns true if the signature is valid
	 */
	verify(sig: Uint8Array, data: Uint8Array, options?: VerifyOptions): Promise<boolean>;
}

/** encoded commit block and its CID */
export interface EncodedCommit {
	/** commit CID */
	cid: CidLink;
	/** DAG-CBOR commit bytes */
	bytes: Uint8Array<ArrayBuffer>;
}

/**
 * encodes a signed commit to DAG-CBOR and computes its CID
 *
 * @param commit signed commit
 * @returns commit CID and encoded bytes
 */
export const encodeCommit = (commit: Commit): EncodedCommit => {
	const bytes = CBOR.encode(commit);
	const cid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytes));

	return { cid, bytes };
};

/**
 * decodes a signed commit from DAG-CBOR bytes
 *
 * @param bytes encoded commit bytes
 * @returns decoded commit
 * @throws {CommitVerificationError} if the bytes are not a valid v3 commit
 */
export const decodeCommit = (bytes: Uint8Array): Commit => {
	const value = CBOR.decode(bytes);
	if (!isDecodedCommit(value)) {
		throw new CommitVerificationError(`expected signed v3 commit block`);
	}

	return value;
};

/**
 * signs an unsigned commit
 *
 * @param unsigned unsigned commit
 * @param signer commit signer
 * @returns signed commit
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
 * verifies a commit signature
 *
 * @param commit signed commit
 * @param publicKey public key verifier
 * @param options verification options
 * @returns true if the signature is valid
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
