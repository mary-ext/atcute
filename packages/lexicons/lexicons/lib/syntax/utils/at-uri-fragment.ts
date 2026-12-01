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
		c === 0x25 || // %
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
		c === 0x2f || // /
		c === 0x5c // \
	);
};

// #__NO_SIDE_EFFECTS__
export const isValidAtUriFragment = (input: string, hash: number): boolean => {
	const len = input.length;
	const fragmentStart = hash + 1;
	if (fragmentStart >= len || input.charCodeAt(fragmentStart) !== 0x2f) {
		return false;
	}

	for (let idx = fragmentStart; idx < len; idx++) {
		if (!isFragmentChar(input.charCodeAt(idx))) {
			return false;
		}
	}

	return true;
};
