import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import { encode, fromBytes, toBytes } from '@atcute/cbor';
import type { VerifyOptions } from '@atcute/crypto';
import type { Did } from '@atcute/lexicons/syntax';

import type { LabelFields } from './source.ts';

type Label = ComAtprotoLabelDefs.Label;

/** signer for label bytes */
export interface LabelSigner {
	/**
	 * signs encoded label bytes
	 *
	 * @param data encoded unsigned label bytes
	 * @returns signature bytes
	 */
	sign(data: Uint8Array): Promise<Uint8Array>;
}

/** verifier for label signatures */
export interface LabelVerifier {
	/**
	 * verifies a label signature
	 *
	 * @param sig signature bytes
	 * @param data encoded unsigned label bytes
	 * @param options verification options
	 * @returns true if the signature is valid
	 */
	verify(sig: Uint8Array, data: Uint8Array, options?: VerifyOptions): Promise<boolean>;
}

/** label with a required signature */
export interface SignedLabel extends Label {
	sig: NonNullable<Label['sig']>;
}

/**
 * creates a canonical unsigned label. verifiers encode labels as received, so what's sent has to match what
 * was signed down to omitted fields.
 *
 * @param src DID of the labeler
 * @param fields label contents
 * @returns unsigned label
 */
export const createLabel = (src: Did, fields: LabelFields): Label => {
	return {
		ver: 1,
		src,
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- plain string in databases
		uri: fields.uri as Label['uri'],
		cid: fields.cid || undefined,
		val: fields.val,
		neg: fields.neg ? true : undefined,
		cts: fields.cts,
		exp: fields.exp || undefined,
	};
};

/**
 * signs a label
 *
 * @param src DID of the labeler
 * @param fields label contents
 * @param signer label signer
 * @returns signed label
 */
export const signLabel = async (src: Did, fields: LabelFields, signer: LabelSigner): Promise<SignedLabel> => {
	const label = createLabel(src, fields);
	const sig = await signer.sign(encode(label));

	return { ...label, sig: toBytes(sig) };
};

/**
 * verifies a label's signature. does not check its `src`, or whether it has expired
 *
 * @param label label to verify
 * @param verifier `#atproto_label` key from the DID document of the label's `src`
 * @param options verification options
 * @returns true if the signature is valid, false if it's invalid or missing
 */
export const verifyLabel = async (
	label: Label,
	verifier: LabelVerifier,
	options?: VerifyOptions,
): Promise<boolean> => {
	const { ver, src, uri, cid, val, neg, cts, exp, sig } = label;
	if (sig === undefined) {
		return false;
	}

	// only fields from the specification are signed, `$type` isn't one of them
	return await verifier.verify(fromBytes(sig), encode({ ver, src, uri, cid, val, neg, cts, exp }), options);
};
