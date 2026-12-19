import { isAsciiAlphaNum } from './ascii.ts';

// a general at-uri is bounded by the spec's overall 8 KB limit; the JSON-pointer fragment is otherwise
// unbounded structurally
export const AT_URI_MAX_LENGTH = 8 * 1024;

const isFragmentChar = (c: number): boolean => {
	return (
		isAsciiAlphaNum(c) ||
		c === 0x2e || // .
		c === 0x5f || // _
		c === 0x7e || // ~
		c === 0x3a || // :
		c === 0x40 || // @
		c === 0x21 || // !
		c === 0x24 || // $
		c === 0x26 || // &
		c === 0x27 || // '
		c === 0x29 || // )
		c === 0x28 || // (
		c === 0x2a || // *
		c === 0x2b || // +
		c === 0x2c || // ,
		c === 0x3b || // ;
		c === 0x3d || // =
		c === 0x2d || // -
		c === 0x5b || // [
		c === 0x5d || // ]
		c === 0x2f // /
	);
};

const hexValue = (c: number): number => {
	if (c >= 0x30 && c <= 0x39) {
		return c - 0x30;
	}

	const lower = c | 0x20;
	if (lower >= 0x61 && lower <= 0x66) {
		return lower - 0x57;
	}

	return -1;
};

// #__NO_SIDE_EFFECTS__
export const isValidAtUriFragment = (input: string, hash: number): boolean => {
	const len = input.length;
	const fragmentStart = hash + 1;
	if (fragmentStart >= len || input.charCodeAt(fragmentStart) !== 0x2f) {
		return false;
	}

	// the fragment is a JSON pointer that gets percent-decoded, so its escapes must be well-formed and
	// decode to UTF-8, as `decodeURIComponent` requires. escaped bytes are checked against Unicode's table
	// of well-formed UTF-8 sequences: no overlong forms, surrogates, or code points past U+10FFFF
	let pending = 0;
	let min = 0x80;
	let max = 0xbf;

	for (let idx = fragmentStart; idx < len; idx++) {
		const c = input.charCodeAt(idx);

		if (c !== 0x25) {
			if (pending !== 0 || !isFragmentChar(c)) {
				return false;
			}

			continue;
		}

		const hi = hexValue(input.charCodeAt(idx + 1));
		const lo = hexValue(input.charCodeAt(idx + 2));
		if (hi === -1 || lo === -1) {
			return false;
		}

		const byte = (hi << 4) | lo;
		idx += 2;

		if (pending !== 0) {
			if (byte < min || byte > max) {
				return false;
			}

			pending--;
			min = 0x80;
			max = 0xbf;
		} else if (byte >= 0x80) {
			if (byte < 0xc2 || byte > 0xf4) {
				return false;
			}

			if (byte < 0xe0) {
				pending = 1;
			} else if (byte < 0xf0) {
				pending = 2;

				if (byte === 0xe0) {
					min = 0xa0;
				} else if (byte === 0xed) {
					max = 0x9f;
				}
			} else {
				pending = 3;

				if (byte === 0xf0) {
					min = 0x90;
				} else if (byte === 0xf4) {
					max = 0x8f;
				}
			}
		}
	}

	return pending === 0;
};
