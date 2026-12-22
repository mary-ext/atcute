import { vi } from 'vitest';

import { testCodec } from './_test-util/codec-suite.ts';
import * as base16Node from './bases/base16-node.ts';
import * as base16Polyfill from './bases/base16-web-polyfill.ts';
import { toBase32 as toBase32Bun } from './bases/base32-encode.bun.ts';
import { fromBase32, toBase32 } from './bases/base32.ts';
import { fromBase58Btc, toBase58Btc } from './bases/base58.ts';
import * as base64Node from './bases/base64-node.ts';
import * as base64Polyfill from './bases/base64-web-polyfill.ts';

// fill uninitialized buffers, so that bytes a decoder forgets to write aren't masked by zeroes
vi.mock(import('@atcute/uint8array'), async (importOriginal) => ({
	...(await importOriginal()),
	allocUnsafe: (size) => new Uint8Array(size).fill(0xaa),
}));

testCodec('base16', 'node', { encode: base16Node.toBase16, decode: base16Node.fromBase16 });
testCodec('base16', 'polyfill', { encode: base16Polyfill.toBase16, decode: base16Polyfill.fromBase16 });

testCodec('base32', 'default', { encode: toBase32, decode: fromBase32 });
testCodec('base32', 'bun', { encode: toBase32Bun, decode: fromBase32 });

testCodec('base58btc', 'default', { encode: toBase58Btc, decode: fromBase58Btc });

for (const [backend, impl] of [
	['node', base64Node],
	['polyfill', base64Polyfill],
] as const) {
	testCodec('base64', backend, { encode: impl.toBase64, decode: impl.fromBase64 });
	testCodec('base64pad', backend, { encode: impl.toBase64Pad, decode: impl.fromBase64Pad });
	testCodec('base64url', backend, { encode: impl.toBase64Url, decode: impl.fromBase64Url });
	testCodec('base64urlpad', backend, { encode: impl.toBase64UrlPad, decode: impl.fromBase64UrlPad });
}
