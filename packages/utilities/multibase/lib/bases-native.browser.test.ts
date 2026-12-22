import { testCodec } from './_test-util/codec-suite.ts';
import * as base16 from './bases/base16-web-native.ts';
import * as base64 from './bases/base64-web-native.ts';

// these need `Uint8Array.fromHex()` and `Uint8Array.fromBase64()`, which node 24 doesn't have
testCodec('base16', 'native', { encode: base16.toBase16, decode: base16.fromBase16 });
testCodec('base64', 'native', { encode: base64.toBase64, decode: base64.fromBase64 });
testCodec('base64pad', 'native', { encode: base64.toBase64Pad, decode: base64.fromBase64Pad });
testCodec('base64url', 'native', { encode: base64.toBase64Url, decode: base64.fromBase64Url });
testCodec('base64urlpad', 'native', { encode: base64.toBase64UrlPad, decode: base64.fromBase64UrlPad });
