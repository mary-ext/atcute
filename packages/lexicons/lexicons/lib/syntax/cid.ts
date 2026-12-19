/** represents a content identifier (CID) */
export type Cid = string;

const DASL_CID_RE = /^baf[ky]rei[a-z2-7]{52}$/;

// #__NO_SIDE_EFFECTS__
export const isCid = (input: unknown): input is Cid => {
	if (typeof input !== 'string' || input.length !== 59) {
		return false;
	}

	// `b` + base32 of 36 bytes: version (01), codec (55 or 71), sha-256 (12), digest length (20), then the
	// 32-byte digest. 288 bits take 58 characters, which leaves two of them narrower than the alphabet.
	// checked by position rather than in the regex, as splitting its character run makes it slower

	// the 8th character holds the digest length's last 2 bits, always 0, then 3 digest bits: a-h
	const eighth = input.charCodeAt(7);
	if (eighth < 0x61 || eighth > 0x68) {
		return false;
	}

	// the last character holds 3 digest bits then 2 padding bits that must be 0: a, e, i, m, q, u, y
	// (alphabet values 0 to 24 in steps of 4) or 4 (28). the regex rules out anything past `z`
	const last = input.charCodeAt(58);
	if (last !== 0x34 && (last < 0x61 || ((last - 0x61) & 3) !== 0)) {
		return false;
	}

	return DASL_CID_RE.test(input);
};
