import { isNsid } from '@atcute/lexicons/syntax';

/**
 * checks whether a string is either a valid NSID or a wildcard pattern that ends with `.*` whose prefix is a
 * valid NSID segment
 *
 * @param pattern NSID or wildcard pattern to validate
 * @returns true if valid
 */
export const isValidLexiconPattern = (pattern: string): boolean => {
	if (pattern.endsWith('.*')) {
		return isNsid(`${pattern.slice(0, -2)}.x`);
	}
	return isNsid(pattern);
};

/**
 * checks whether an NSID matches an exact NSID or `.*` prefix pattern
 *
 * @param nsid NSID to test
 * @param pattern exact NSID or wildcard pattern ending with `.*`
 * @returns true if the NSID matches the pattern
 */
export const matchesLexiconPattern = (nsid: string, pattern: string): boolean => {
	if (pattern.endsWith('.*')) {
		return nsid.startsWith(pattern.slice(0, -1));
	}
	return nsid === pattern;
};
