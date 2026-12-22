import { Buffer as NodeBuffer } from 'node:buffer';

import { allocUnsafe } from '@atcute/uint8array';

const INVALID_RE = /[^0-9a-f]/;

const _hexSlice = /*#__PURE__*/ (() => NodeBuffer.prototype.hexSlice)();
const _hexWrite = /*#__PURE__*/ (() => NodeBuffer.prototype.hexWrite)();

export const fromBase16 = (str: string): Uint8Array<ArrayBuffer> => {
	// `hexWrite` only looks at the low byte of each code unit, so it would read characters like U+0130 as `0`
	if (INVALID_RE.test(str)) {
		throw new SyntaxError(`invalid base16 string`);
	}
	if (str.length & 1) {
		throw new SyntaxError(`unexpected end of base16 string`);
	}

	const bytes = allocUnsafe(str.length >>> 1);

	_hexWrite.call(bytes, str);
	return bytes;
};

export const toBase16 = (bytes: Uint8Array): string => {
	return _hexSlice.call(bytes);
};
