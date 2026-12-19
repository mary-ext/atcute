import { type ActorIdentifier, isActorIdentifier } from './at-identifier.ts';
import { type Did, isDid } from './did.ts';
import { type Nsid, isNsid } from './nsid.ts';
import { type RecordKey, isRecordKey } from './record-key.ts';
import {
	type ParsedSpaceResourceUri,
	type SpaceResourceUri,
	isSpaceResourceUri,
	parseSpaceResourceUri,
} from './space-uri.ts';
import {
	AT_URI_MAX_LENGTH,
	isValidAtUriFragment,
	isValidAtUriFragmentEscapes,
} from './utils/at-uri-fragment.ts';

/**
 * represents a public AT Protocol URI, addressing an entire repository, a specific collection within a
 * repository, or a record.
 *
 * it allows using handles over DIDs, but this means that it won't be stable.
 */
export type PublicResourceUri =
	| `at://${ActorIdentifier}`
	| `at://${ActorIdentifier}/${Nsid}`
	| `at://${ActorIdentifier}/${Nsid}/${RecordKey}`;

/** parsed components of a {@link PublicResourceUri} */
export type ParsedPublicResourceUri =
	| {
			type: 'public';
			repo: ActorIdentifier;
			collection: undefined;
			rkey: undefined;
			fragment: string | undefined;
	  }
	| {
			type: 'public';
			repo: ActorIdentifier;
			collection: Nsid;
			rkey: undefined;
			fragment: string | undefined;
	  }
	| {
			type: 'public';
			repo: ActorIdentifier;
			collection: Nsid;
			rkey: RecordKey;
			fragment: string | undefined;
	  };

/**
 * represents a general AT Protocol URI, addressing either public repository data (`at://...`) or permissioned
 * space data (`at:space/...`).
 */
export type ResourceUri = PublicResourceUri | SpaceResourceUri;

/** parsed components of a {@link ResourceUri}, discriminated on `type` */
export type ParsedResourceUri = ParsedPublicResourceUri | ParsedSpaceResourceUri;

// minimum valid non-canonical public at-uri is `at://a.a` (8 chars)
const AT_URI_MIN_LENGTH = 8;

// minimum canonical at-uri is `at://did:m:v/a.b.c/x` (20 chars)
const CANONICAL_AT_URI_MIN_LENGTH = 5 + 7 + 1 + 5 + 1 + 1;
// a canonical at-uri carries no fragment, so its length is bounded by the structural maximum:
// `at://` + DID (2048) + `/` + NSID (317) + `/` + rkey (512)
const CANONICAL_AT_URI_MAX_LENGTH = 5 + 2048 + 1 + 317 + 1 + 512;

// repo: [a-zA-Z0-9._:%-]
// collection: [a-zA-Z0-9.-]
// rkey: [a-zA-Z0-9._~:@!$&%')(*+,;=-]
// fragment: /[a-zA-Z0-9._~:@!$&%')(*+,;=\-[\]/]*
const ATURI_RE =
	/^at:\/\/([a-zA-Z0-9._:%-]+)(?:\/([a-zA-Z0-9-.]+)(?:\/([a-zA-Z0-9._~:@!$&%')(*+,;=-]+))?)?(?:#(\/[a-zA-Z0-9._~:@!$&%')(*+,;=\-[\]/]*))?$/;

/**
 * checks if a value is a valid {@link PublicResourceUri} (`at://...`).
 *
 * @param input value to validate
 * @returns whether the value is a valid public AT Protocol URI
 */
// #__NO_SIDE_EFFECTS__
export const isPublicResourceUri = (input: unknown): input is PublicResourceUri => {
	if (typeof input !== 'string') {
		return false;
	}

	const len = input.length;
	if (len < AT_URI_MIN_LENGTH || len > AT_URI_MAX_LENGTH) {
		return false;
	}

	if (
		input.charCodeAt(0) !== 0x61 ||
		input.charCodeAt(1) !== 0x74 ||
		input.charCodeAt(2) !== 0x3a ||
		input.charCodeAt(3) !== 0x2f ||
		input.charCodeAt(4) !== 0x2f
	) {
		return false;
	}

	const hash = input.indexOf('#', 5);
	const stop = hash === -1 ? len : hash;

	if (hash !== -1 && !isValidAtUriFragment(input, hash)) {
		return false;
	}

	const firstSlash = input.indexOf('/', 5);
	let repoEnd = stop;
	let collection: string | undefined;
	let rkey: string | undefined;

	if (firstSlash !== -1 && firstSlash < stop) {
		repoEnd = firstSlash;

		const collectionStart = firstSlash + 1;
		if (collectionStart >= stop) {
			return false;
		}

		const secondSlash = input.indexOf('/', collectionStart);
		if (secondSlash !== -1 && secondSlash < stop) {
			if (secondSlash === collectionStart || secondSlash + 1 >= stop) {
				return false;
			}

			const thirdSlash = input.indexOf('/', secondSlash + 1);
			if (thirdSlash !== -1 && thirdSlash < stop) {
				return false;
			}

			collection = input.substring(collectionStart, secondSlash);
			rkey = input.substring(secondSlash + 1, stop);
		} else {
			collection = input.substring(collectionStart, stop);
		}
	}

	if (repoEnd <= 5) {
		return false;
	}

	const repo = input.substring(5, repoEnd);

	return (
		isActorIdentifier(repo) &&
		(collection === undefined || isNsid(collection)) &&
		(rkey === undefined || isRecordKey(rkey))
	);
};

/**
 * parses a {@link PublicResourceUri} (`at://...`) into its components.
 *
 * @param input public AT Protocol URI string to parse
 * @returns parsed public resource URI components
 * @throws {SyntaxError} if the input is not a valid public AT Protocol URI
 */
// #__NO_SIDE_EFFECTS__
export const parsePublicResourceUri = (input: string): ParsedPublicResourceUri => {
	const len = input.length;
	if (len < AT_URI_MIN_LENGTH || len > AT_URI_MAX_LENGTH) {
		throw new SyntaxError(`invalid at-uri: ${input}`);
	}

	const match = ATURI_RE.exec(input);
	if (match === null) {
		throw new SyntaxError(`invalid at-uri: ${input}`);
	}

	const r = match[1]!;
	const c = match[2];
	const k = match[3];
	const f = match[4];

	if (f !== undefined && !isValidAtUriFragmentEscapes(f)) {
		throw new SyntaxError(`invalid fragment in at-uri: ${input}`);
	}

	if (!isActorIdentifier(r)) {
		throw new SyntaxError(`invalid repo in at-uri: ${r}`);
	}

	// the rkey group is nested inside the collection group, so rkey implies collection
	if (c === undefined) {
		return { type: 'public', repo: r, collection: undefined, rkey: undefined, fragment: f };
	}

	if (!isNsid(c)) {
		throw new SyntaxError(`invalid collection in at-uri: ${c}`);
	}

	if (k === undefined) {
		return { type: 'public', repo: r, collection: c, rkey: undefined, fragment: f };
	}

	if (!isRecordKey(k)) {
		throw new SyntaxError(`invalid rkey in at-uri: ${k}`);
	}

	return { type: 'public', repo: r, collection: c, rkey: k, fragment: f };
};

/**
 * checks if a value is a valid {@link ResourceUri} (`at://...` or `at:space/...`).
 *
 * @param input value to validate
 * @returns whether the value is a valid AT Protocol URI
 */
// #__NO_SIDE_EFFECTS__
export const isResourceUri = (input: unknown): input is ResourceUri => {
	return isPublicResourceUri(input) || isSpaceResourceUri(input);
};

/**
 * parses a {@link ResourceUri} (`at://...` or `at:space/...`) into its components.
 *
 * @param input AT Protocol URI string to parse
 * @returns parsed resource URI components discriminated on `type`
 * @throws {SyntaxError} if the input is not a valid AT Protocol URI
 */
// #__NO_SIDE_EFFECTS__
export const parseResourceUri = (input: string): ParsedResourceUri => {
	if (input.startsWith('at:space/')) {
		return parseSpaceResourceUri(input);
	}

	return parsePublicResourceUri(input);
};

/**
 * represents a canonical AT Protocol URI for a specific public record.
 *
 * this URI format uses the account's DID as the authority, ensuring that the URI remains valid even as the
 * account changes handles, uniquely identifying a specific piece of record within AT Protocol.
 */
export type CanonicalResourceUri = `at://${Did}/${Nsid}/${RecordKey}`;

export type ParsedCanonicalResourceUri = {
	repo: Did;
	collection: Nsid;
	rkey: RecordKey;
};

// #__NO_SIDE_EFFECTS__
export const isCanonicalResourceUri = (input: unknown): input is CanonicalResourceUri => {
	if (typeof input !== 'string') {
		return false;
	}

	const len = input.length;
	if (len < CANONICAL_AT_URI_MIN_LENGTH || len > CANONICAL_AT_URI_MAX_LENGTH) {
		return false;
	}

	// must start with "at://"
	if (
		input.charCodeAt(0) !== 0x61 ||
		input.charCodeAt(1) !== 0x74 ||
		input.charCodeAt(2) !== 0x3a ||
		input.charCodeAt(3) !== 0x2f ||
		input.charCodeAt(4) !== 0x2f
	) {
		return false;
	}

	const firstSlash = input.indexOf('/', 5);
	if (firstSlash === -1) {
		return false;
	}

	const secondSlash = input.indexOf('/', firstSlash + 1);
	if (secondSlash === -1) {
		return false;
	}

	const repo = input.substring(5, firstSlash);
	const collection = input.substring(firstSlash + 1, secondSlash);
	// a canonical uri has no fragment; any '#' falls into the rkey and is rejected by isRecordKey
	const rkey = input.substring(secondSlash + 1);

	return isDid(repo) && isNsid(collection) && isRecordKey(rkey);
};

// #__NO_SIDE_EFFECTS__
export const parseCanonicalResourceUri = (input: string): ParsedCanonicalResourceUri => {
	const len = input.length;
	if (len < CANONICAL_AT_URI_MIN_LENGTH || len > CANONICAL_AT_URI_MAX_LENGTH) {
		throw new SyntaxError(`invalid canonical-at-uri: ${input}`);
	}

	const match = ATURI_RE.exec(input);
	if (match === null) {
		throw new SyntaxError(`invalid canonical-at-uri: ${input}`);
	}

	const [, r, c, k, f] = match;

	if (!isDid(r)) {
		throw new SyntaxError(`invalid repo in canonical-at-uri: ${r}`);
	}

	if (!isNsid(c)) {
		throw new SyntaxError(`invalid collection in canonical-at-uri: ${c}`);
	}

	if (!isRecordKey(k)) {
		throw new SyntaxError(`invalid rkey in canonical-at-uri: ${k}`);
	}

	// a canonical uri has no fragment
	if (f !== undefined) {
		throw new SyntaxError(`unexpected fragment in canonical-at-uri: ${input}`);
	}

	return { repo: r, collection: c, rkey: k };
};
