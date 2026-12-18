import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, platform } from 'node:process';

import {
	getGraphemeLength as getGraphemeLengthJs,
	isGraphemeLengthInRange as isGraphemeLengthInRangeJs,
} from './index.ts';
import { isLatin1WithoutCr } from './utils.ts';

type GraphemeBinding = {
	getGraphemeLength: (str: string) => number;
	isGraphemeLengthInRange: (str: string, min: number, max: number) => boolean;
};

const getPrebuildDir = (): string => {
	if (platform === 'linux') {
		let libc: 'musl' | 'glibc' | null = null;
		try {
			const maps = readFileSync('/proc/self/maps', 'utf-8');
			if (maps.includes('ld-musl-') || maps.includes('libc.musl-')) {
				libc = 'musl';
			} else if (maps.includes('libc.so') || maps.includes('libc-')) {
				libc = 'glibc';
			}
		} catch {
			const ldd = readFileSync('/usr/bin/ldd', 'utf-8');
			libc = ldd.includes('musl') ? 'musl' : ldd.includes('GNU C Library') ? 'glibc' : null;
		}
		if (libc === null) {
			throw new Error(`unable to detect libc`);
		}
		return `${platform}-${arch}-${libc}`;
	}
	return `${platform}-${arch}`;
};

/**
 * whether the native module is available for the current runtime.
 *
 * @internal
 */
export let hasNative = false;

/**
 * returns the grapheme length of a string
 *
 * @param text string to count graphemes in
 * @returns grapheme count
 */
export let getGraphemeLength: (text: string) => number = getGraphemeLengthJs;

/**
 * checks if the grapheme length of a string is within the specified range
 *
 * @param text string to check
 * @param min minimum grapheme length (inclusive)
 * @param max maximum grapheme length (inclusive)
 * @returns true if the grapheme length is within range
 */
export let isGraphemeLengthInRange: (text: string, min: number, max: number) => boolean =
	isGraphemeLengthInRangeJs;

try {
	const require = createRequire(import.meta.url);
	const binding: GraphemeBinding = require(`../prebuilds/${getPrebuildDir()}/grapheme.node`);

	const nativeGetGraphemeLength = binding.getGraphemeLength;
	const nativeIsGraphemeLengthInRange = binding.isGraphemeLengthInRange;

	getGraphemeLength = (text) => {
		// the JS Latin-1 scan only beats the native round-trip on short strings; past ~2 dozen units the
		// native copy-and-count is faster, so gate the shortcut by length rather than always scanning.
		if (text.length <= 24 && isLatin1WithoutCr(text)) {
			return text.length;
		}
		return nativeGetGraphemeLength(text);
	};

	isGraphemeLengthInRange = (text, min, max) => {
		const utf16Len = text.length;

		if (utf16Len < min) {
			return false;
		}
		if ((min === 0 || min === 1) && utf16Len <= max) {
			return true;
		}

		// reaching here means the string already exceeds max (or clears a nonzero min floor), so it is
		// long enough that native counting with early termination beats a full JS ASCII pre-scan.
		return nativeIsGraphemeLengthInRange(text, min, max);
	};

	hasNative = true;
} catch {
	/* empty */
}
