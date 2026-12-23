import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { verifySigWithDidKey } from '@atcute/crypto';
import { type Handle, isHandle } from '@atcute/lexicons/syntax';
import { fromBase64Url, toBase32, toBase64Url } from '@atcute/multibase';
import { toSha256Sync } from '@atcute/uint8array';

import type * as t from './types.ts';

const SIGNATURE_LENGTH = 64;

// #region hashing and encoding

/**
 * computes the CID of a signed operation, which the operation following it refers to as `prev`
 *
 * @param op signed operation
 * @returns CID string
 */
export const getOperationCid = (op: t.CompatibleOperationOrTombstone): string => {
	return CID.toString(CID.createSync(CID.CODEC_DCBOR, CBOR.encode(op)));
};

/**
 * derives the DID created by a genesis operation
 *
 * @param op signed genesis operation
 * @returns did:plc identifier
 * @throws {TypeError} if it's not a genesis operation
 */
export const deriveDid = (op: t.CompatibleOperation): t.DidPlcString => {
	if (op.prev !== null) {
		throw new TypeError(`expected a genesis operation`);
	}

	return `did:plc:${toBase32(toSha256Sync(CBOR.encode(op)).subarray(0, 15))}`;
};

const encodeUnsignedOperation = ({
	// unsigned types accept signed operations, and a leftover signature would end up being signed
	sig: _sig,
	...unsigned
}: (t.CompatibleOperationOrTombstone | t.UnsignedOperationOrTombstone) & {
	sig?: string;
}): Uint8Array<ArrayBuffer> => {
	return CBOR.encode(unsigned);
};

// #endregion

// #region reading

/**
 * converts a legacy `create` operation into its current form. the result keeps its signature, but only the
 * original can be verified or hashed
 *
 * @param op operation to convert
 * @returns converted operation, or `op` itself if it's already in the current form
 */
export const normalizeOperation = (op: t.CompatibleOperation): t.Operation => {
	if (op.type === 'create') {
		return {
			type: 'plc_operation',
			prev: op.prev,
			rotationKeys: [op.recoveryKey, op.signingKey],
			verificationMethods: { atproto: op.signingKey },
			alsoKnownAs: [wrapAtprotoPrefix(op.handle)],
			services: {
				atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: wrapHttpPrefix(op.service) },
			},
			sig: op.sig,
		};
	}

	return op;
};

/**
 * reads the identity fields of an operation
 *
 * @param op operation to read from
 * @returns copy of the identity fields
 */
export const extractOperationData = (op: t.CompatibleOperation): t.OperationData => {
	return cloneOperationData(normalizeOperation(op));
};

const cloneOperationData = (data: t.OperationData): t.OperationData => {
	return {
		rotationKeys: [...data.rotationKeys],
		verificationMethods: { ...data.verificationMethods },
		alsoKnownAs: [...data.alsoKnownAs],
		services: Object.fromEntries(
			Object.entries(data.services).map(([id, { type, endpoint }]) => [id, { type, endpoint }]),
		),
	};
};

const wrapHttpPrefix = (str: string): string => {
	if (str.startsWith('http://') || str.startsWith('https://')) {
		return str;
	}

	return `https://${str}`;
};

const wrapAtprotoPrefix = (str: string): string => {
	if (str.startsWith('at://')) {
		return str;
	}

	const stripped = str.replace('http://', '').replace('https://', '');

	return `at://${stripped}`;
};

// #endregion

// #region building

/**
 * builds an operation creating a new identity
 *
 * @param data identity fields
 * @returns unsigned genesis operation
 */
export const buildGenesisOperation = (data: t.OperationData): t.UnsignedOperation => {
	return { type: 'plc_operation', prev: null, ...cloneOperationData(data) };
};

/**
 * builds an operation updating an identity.
 *
 * to undo operations through a dispute, pass the last operation that should be kept as `base`.
 *
 * @param base operation to follow
 * @param update returns the fields to change, the rest are carried over from `base`
 * @returns unsigned operation
 */
export const buildUpdateOperation = (
	base: t.CompatibleOperation,
	update: (current: t.OperationData) => Partial<t.OperationData>,
): t.UnsignedOperation => {
	const current = normalizeOperation(base);
	const patch = update(cloneOperationData(current));

	return {
		type: 'plc_operation',
		prev: getOperationCid(base),
		...cloneOperationData({
			rotationKeys: patch.rotationKeys ?? current.rotationKeys,
			verificationMethods: patch.verificationMethods ?? current.verificationMethods,
			alsoKnownAs: patch.alsoKnownAs ?? current.alsoKnownAs,
			services: patch.services ?? current.services,
		}),
	};
};

/**
 * builds an operation deactivating an identity. it can only be undone through a dispute
 *
 * @param base operation to follow
 * @returns unsigned tombstone
 */
export const buildTombstoneOperation = (base: t.CompatibleOperation): t.UnsignedTombstone => {
	return { type: 'plc_tombstone', prev: getOperationCid(base) };
};

/**
 * replaces the atproto handle in a list of aliases, or adds it if there is none
 *
 * @param alsoKnownAs current aliases
 * @param handle new handle, without the `at://` prefix
 * @returns new list, with aliases other than the handle kept in place
 * @throws {TypeError} if the handle is invalid
 */
export const replaceHandle = (alsoKnownAs: readonly string[], handle: Handle): string[] => {
	if (!isHandle(handle)) {
		throw new TypeError(`invalid handle: ${String(handle)}`);
	}

	const alias = `at://${handle}`;

	// the first `at://` alias is the one that counts as the handle
	const index = alsoKnownAs.findIndex((uri) => uri.startsWith('at://'));
	if (index === -1) {
		return [alias, ...alsoKnownAs];
	}

	return alsoKnownAs.with(index, alias).filter((uri, idx) => idx === index || uri !== alias);
};

// #endregion

// #region signing

/**
 * signs an operation
 *
 * @param op operation to sign, whose existing signature is replaced if it has one
 * @param signer signer for a rotation key of the operation it follows, or its own for a genesis operation
 * @returns signed operation
 * @throws {TypeError} if the signer returns a signature that's not 64 bytes long
 */
export const signOperation = async <T extends t.UnsignedOperationOrTombstone>(
	op: T,
	signer: t.PlcSigner,
): Promise<T & { sig: string }> => {
	const sig = await signer.sign(encodeUnsignedOperation(op));
	if (sig.length !== SIGNATURE_LENGTH) {
		throw new TypeError(`expected a signature of ${SIGNATURE_LENGTH} bytes, got ${sig.length}`);
	}

	return { ...op, sig: toBase64Url(sig) };
};

/**
 * finds which key signed an operation. use {@link verifyOperation} to check whether it can follow another
 *
 * @param allowedSigners keys to check, in order
 * @param op signed operation
 * @returns first matching key, or null if there is none or the signature is malformed
 */
export const verifyOperationSignature = async (
	allowedSigners: readonly t.DidKeyString[],
	op: t.CompatibleOperationOrTombstone,
): Promise<t.DidKeyString | null> => {
	let sig: Uint8Array<ArrayBuffer>;
	try {
		sig = fromBase64Url(op.sig);
	} catch {
		return null;
	}

	const data = encodeUnsignedOperation(op);

	for (const key of allowedSigners) {
		if (await verifySigWithDidKey(key, sig, data)) {
			return key;
		}
	}

	return null;
};

// #endregion
