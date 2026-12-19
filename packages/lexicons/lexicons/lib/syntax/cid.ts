/** represents a content identifier (CID) */
export type Cid = string;

// `b` + base32 of 36 bytes: version (01), codec (55 or 71), sha-256 (12), digest length (20), then 32-byte
// digest. the 8th char carries the last 2 zero bits of `0x20` (`a`-`h`), and the last char carries 2 zero
// padding bits (`a`, `e`, `i`, `m`, `q`, `u`, `y`, `4`).
const DASL_CID_RE = /^baf[ky]rei[a-h][a-z2-7]{50}[aeimquy4]$/;

// #__NO_SIDE_EFFECTS__
export const isCid = (input: unknown): input is Cid => {
	return typeof input === 'string' && input.length === 59 && DASL_CID_RE.test(input);
};
