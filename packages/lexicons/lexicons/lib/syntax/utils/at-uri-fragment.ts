// a general at-uri is bounded by the spec's overall 8 KB limit; the JSON-pointer fragment is otherwise
// unbounded structurally
export const AT_URI_MAX_LENGTH = 8 * 1024;

const AT_URI_FRAGMENT_RE = /^\/[a-zA-Z0-9._~:@!$&')(*+,;=%[\]/-]*$/;

// #__NO_SIDE_EFFECTS__
export const isValidAtUriFragmentEscapes = (fragment: string): boolean => {
	// fragments are JSON pointers that get percent-decoded, so escapes must decode to valid UTF-8
	if (fragment.includes('%')) {
		try {
			decodeURIComponent(fragment);
		} catch {
			return false;
		}
	}

	return true;
};

// #__NO_SIDE_EFFECTS__
export const isValidAtUriFragment = (input: string, hash: number): boolean => {
	const fragment = input.slice(hash + 1);
	return AT_URI_FRAGMENT_RE.test(fragment) && isValidAtUriFragmentEscapes(fragment);
};
