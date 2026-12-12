import { type DidDocument, defs } from '@atcute/identity';
import type { Did } from '@atcute/lexicons/syntax';
import { isResponseOk, parseResponseAsJson, pipe, validateJsonWith } from '@atcute/util-fetch';

export const fetchDocHandler = pipe(
	isResponseOk,
	parseResponseAsJson(/^application\/(?:did\+json|did\+ld\+json|json)$/, 20 * 1024),
	validateJsonWith(defs.didDocument),
);

export const assertDocumentId = (doc: DidDocument, did: Did): void => {
	if (doc.id !== did) {
		throw new TypeError(`did document id mismatch; got=${doc.id}`);
	}
};
