import * as CBOR from '@atcute/cbor';
import { concat } from '@atcute/uint8array';

/** encodes a map out of already encoded values, in the given order */
export const rawCborMap = (pairs: [key: string, value: Uint8Array][]): Uint8Array => {
	return concat([Uint8Array.of(0xa0 | pairs.length), ...pairs.flatMap(([k, v]) => [CBOR.encode(k), v])]);
};
