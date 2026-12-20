import { type Did, isDid } from './did.ts';
import { type Nsid, isNsid } from './nsid.ts';
import { type RecordKey, isRecordKey } from './record-key.ts';
import { AT_URI_MAX_LENGTH, isValidAtUriFragmentEscapes } from './utils/at-uri-fragment.ts';

/**
 * represents a reference to an AT Protocol space (`at:space/{spaceDid}/{spaceType}/{skey}`).
 *
 * both `spaceDid` and `spaceType` are canonical identifiers; handles, queries, and fragments are not
 * permitted.
 */
export type SpaceRef = `at:space/${Did}/${Nsid}/${RecordKey}`;

/**
 * represents a canonical AT Protocol URI for a record within a space
 * (`at:space/{spaceDid}/{spaceType}/{skey}/{repo}/{collection}/{rkey}`).
 */
export type SpaceRecordUri = `at:space/${Did}/${Nsid}/${RecordKey}/${Did}/${Nsid}/${RecordKey}`;

/**
 * represents an AT Protocol URI addressing permissioned space data: either a space ref or a record within a
 * space.
 */
export type SpaceResourceUri = SpaceRef | SpaceRecordUri;

/** parsed components of a {@link SpaceRef} */
export interface ParsedSpaceRef {
	spaceDid: Did;
	spaceType: Nsid;
	skey: RecordKey;
}

/** parsed components of a {@link SpaceRecordUri} */
export interface ParsedSpaceRecordUri extends ParsedSpaceRef {
	repo: Did;
	collection: Nsid;
	rkey: RecordKey;
}

/** parsed components of a {@link SpaceResourceUri} (including optional `#/...` fragment) */
export type ParsedSpaceResourceUri =
	| {
			type: 'space';
			spaceDid: Did;
			spaceType: Nsid;
			skey: RecordKey;
			repo: undefined;
			collection: undefined;
			rkey: undefined;
			fragment: string | undefined;
	  }
	| {
			type: 'space';
			spaceDid: Did;
			spaceType: Nsid;
			skey: RecordKey;
			repo: Did;
			collection: Nsid;
			rkey: RecordKey;
			fragment: string | undefined;
	  };

const SPACE_PREFIX_LEN = 9;

// minimum space ref is `at:space/did:a:b/a.b.c/x` (24 chars)
const SPACE_REF_MIN_LENGTH = SPACE_PREFIX_LEN + 7 + 1 + 5 + 1 + 1;
// `at:space/` + DID (2048) + `/` + NSID (317) + `/` + skey (512)
const SPACE_REF_MAX_LENGTH = SPACE_PREFIX_LEN + 2048 + 1 + 317 + 1 + 512;

// minimum space record uri is `at:space/did:a:b/a.b.c/x/did:a:b/a.b.c/x` (40 chars)
const SPACE_RECORD_URI_MIN_LENGTH = SPACE_REF_MIN_LENGTH + 1 + 7 + 1 + 5 + 1 + 1;
// space ref + `/` + DID (2048) + `/` + NSID (317) + `/` + rkey (512)
const SPACE_RECORD_URI_MAX_LENGTH = SPACE_REF_MAX_LENGTH + 1 + 2048 + 1 + 317 + 1 + 512;

const SPACE_URI_RE =
	/^at:space\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)(?:\/([^/?#]+)\/([^/?#]+)\/([^/?#]+))?(?:#(\/[a-zA-Z0-9._~:@!$&%')(*+,;=\-[\]/]*))?$/;

/**
 * checks if a value is a valid {@link SpaceRef} (`at:space/{spaceDid}/{spaceType}/{skey}`).
 *
 * rejects space record URIs, handles, trailing slashes, queries, and fragments.
 *
 * @param input value to validate
 * @returns whether the value is a valid space ref
 */
// #__NO_SIDE_EFFECTS__
export const isSpaceRef = (input: unknown): input is SpaceRef => {
	if (
		typeof input !== 'string' ||
		input.length < SPACE_REF_MIN_LENGTH ||
		input.length > SPACE_REF_MAX_LENGTH
	) {
		return false;
	}

	const match = SPACE_URI_RE.exec(input);
	if (match === null || match[4] !== undefined || match[7] !== undefined) {
		return false;
	}

	return isDid(match[1]) && isNsid(match[2]) && isRecordKey(match[3]);
};

/**
 * parses a {@link SpaceRef} into its components.
 *
 * @param input space ref string to parse
 * @returns parsed space ref components
 * @throws {SyntaxError} if the input is not a valid space ref
 */
// #__NO_SIDE_EFFECTS__
export const parseSpaceRef = (input: string): ParsedSpaceRef => {
	const len = input.length;
	if (len < SPACE_REF_MIN_LENGTH || len > SPACE_REF_MAX_LENGTH) {
		throw new SyntaxError(`invalid space-ref: ${input}`);
	}

	const match = SPACE_URI_RE.exec(input);
	if (match === null || match[4] !== undefined || match[7] !== undefined) {
		throw new SyntaxError(`invalid space-ref: ${input}`);
	}

	const [, spaceDid, spaceType, skey] = match;

	if (!isDid(spaceDid)) {
		throw new SyntaxError(`invalid spaceDid in space-ref: ${spaceDid}`);
	}

	if (!isNsid(spaceType)) {
		throw new SyntaxError(`invalid spaceType in space-ref: ${spaceType}`);
	}

	if (!isRecordKey(skey)) {
		throw new SyntaxError(`invalid skey in space-ref: ${skey}`);
	}

	return { spaceDid, spaceType, skey };
};

/**
 * formats a {@link SpaceRef} from its components.
 *
 * @param spaceDid authority DID hosting the space
 * @param spaceType NSID of the space type
 * @param skey space key
 * @returns formatted space ref string
 */
// #__NO_SIDE_EFFECTS__
export const formatSpaceRef = (spaceDid: Did, spaceType: Nsid, skey: RecordKey): SpaceRef => {
	return `at:space/${spaceDid}/${spaceType}/${skey}`;
};

/**
 * checks if a value is a valid {@link SpaceRecordUri}
 * (`at:space/{spaceDid}/{spaceType}/{skey}/{repo}/{collection}/{rkey}`).
 *
 * rejects bare space refs, handles, trailing slashes, queries, and fragments.
 *
 * @param input value to validate
 * @returns whether the value is a valid space record URI
 */
// #__NO_SIDE_EFFECTS__
export const isSpaceRecordUri = (input: unknown): input is SpaceRecordUri => {
	if (
		typeof input !== 'string' ||
		input.length < SPACE_RECORD_URI_MIN_LENGTH ||
		input.length > SPACE_RECORD_URI_MAX_LENGTH
	) {
		return false;
	}

	const match = SPACE_URI_RE.exec(input);
	if (match === null || match[4] === undefined || match[7] !== undefined) {
		return false;
	}

	return (
		isDid(match[1]) &&
		isNsid(match[2]) &&
		isRecordKey(match[3]) &&
		isDid(match[4]) &&
		isNsid(match[5]) &&
		isRecordKey(match[6])
	);
};

/**
 * parses a {@link SpaceRecordUri} into its components.
 *
 * @param input space record URI string to parse
 * @returns parsed space record URI components
 * @throws {SyntaxError} if the input is not a valid space record URI
 */
// #__NO_SIDE_EFFECTS__
export const parseSpaceRecordUri = (input: string): ParsedSpaceRecordUri => {
	const len = input.length;
	if (len < SPACE_RECORD_URI_MIN_LENGTH || len > SPACE_RECORD_URI_MAX_LENGTH) {
		throw new SyntaxError(`invalid space-record-uri: ${input}`);
	}

	const match = SPACE_URI_RE.exec(input);
	if (match === null || match[4] === undefined || match[7] !== undefined) {
		throw new SyntaxError(`invalid space-record-uri: ${input}`);
	}

	const [, spaceDid, spaceType, skey, repo, collection, rkey] = match;

	if (!isDid(spaceDid)) {
		throw new SyntaxError(`invalid spaceDid in space-record-uri: ${spaceDid}`);
	}

	if (!isNsid(spaceType)) {
		throw new SyntaxError(`invalid spaceType in space-record-uri: ${spaceType}`);
	}

	if (!isRecordKey(skey)) {
		throw new SyntaxError(`invalid skey in space-record-uri: ${skey}`);
	}

	if (!isDid(repo)) {
		throw new SyntaxError(`invalid repo in space-record-uri: ${repo}`);
	}

	if (!isNsid(collection)) {
		throw new SyntaxError(`invalid collection in space-record-uri: ${collection}`);
	}

	if (!isRecordKey(rkey)) {
		throw new SyntaxError(`invalid rkey in space-record-uri: ${rkey}`);
	}

	return { spaceDid, spaceType, skey, repo, collection, rkey };
};

/**
 * formats a {@link SpaceRecordUri} from a space ref (or its parsed components) and record identifiers.
 *
 * @param space space ref string or parsed space ref
 * @param repo DID of the record's author
 * @param collection NSID of the record's collection
 * @param rkey record key
 * @returns formatted space record URI string
 */
// #__NO_SIDE_EFFECTS__
export const formatSpaceRecordUri = (
	space: SpaceRef | ParsedSpaceRef,
	repo: Did,
	collection: Nsid,
	rkey: RecordKey,
): SpaceRecordUri => {
	if (typeof space === 'string') {
		return `${space}/${repo}/${collection}/${rkey}`;
	}

	return `at:space/${space.spaceDid}/${space.spaceType}/${space.skey}/${repo}/${collection}/${rkey}`;
};

/**
 * checks if a value is a valid {@link SpaceResourceUri}: either a 3-segment space ref or a 6-segment space
 * record URI, optionally with a `#/...` JSON-pointer fragment.
 *
 * @param input value to validate
 * @returns whether the value is a valid space resource URI
 */
// #__NO_SIDE_EFFECTS__
export const isSpaceResourceUri = (input: unknown): input is SpaceResourceUri => {
	if (typeof input !== 'string' || input.length < SPACE_REF_MIN_LENGTH || input.length > AT_URI_MAX_LENGTH) {
		return false;
	}

	const match = SPACE_URI_RE.exec(input);
	if (match === null) {
		return false;
	}

	const [, spaceDid, spaceType, skey, repo, collection, rkey, fragment] = match;

	return (
		(fragment === undefined || isValidAtUriFragmentEscapes(fragment)) &&
		isDid(spaceDid) &&
		isNsid(spaceType) &&
		isRecordKey(skey) &&
		(repo === undefined || (isDid(repo) && isNsid(collection) && isRecordKey(rkey)))
	);
};

/**
 * parses a {@link SpaceResourceUri} into its components (including optional `#/...` fragment).
 *
 * @param input space resource URI string to parse
 * @returns parsed space resource URI components
 * @throws {SyntaxError} if the input is not a valid space resource URI
 */
// #__NO_SIDE_EFFECTS__
export const parseSpaceResourceUri = (input: string): ParsedSpaceResourceUri => {
	const len = input.length;
	if (len < SPACE_REF_MIN_LENGTH || len > AT_URI_MAX_LENGTH) {
		throw new SyntaxError(`invalid space-at-uri: ${input}`);
	}

	const match = SPACE_URI_RE.exec(input);
	if (match === null) {
		throw new SyntaxError(`invalid space-at-uri: ${input}`);
	}

	const [, spaceDid, spaceType, skey, repo, collection, rkey, fragment] = match;

	if (fragment !== undefined && !isValidAtUriFragmentEscapes(fragment)) {
		throw new SyntaxError(`invalid fragment in space-at-uri: ${input}`);
	}

	if (!isDid(spaceDid)) {
		throw new SyntaxError(`invalid spaceDid in space-at-uri: ${spaceDid}`);
	}

	if (!isNsid(spaceType)) {
		throw new SyntaxError(`invalid spaceType in space-at-uri: ${spaceType}`);
	}

	if (!isRecordKey(skey)) {
		throw new SyntaxError(`invalid skey in space-at-uri: ${skey}`);
	}

	if (repo === undefined) {
		return {
			type: 'space',
			spaceDid,
			spaceType,
			skey,
			repo: undefined,
			collection: undefined,
			rkey: undefined,
			fragment,
		};
	}

	if (!isDid(repo)) {
		throw new SyntaxError(`invalid repo in space-at-uri: ${repo}`);
	}

	if (!isNsid(collection)) {
		throw new SyntaxError(`invalid collection in space-at-uri: ${collection}`);
	}

	if (!isRecordKey(rkey)) {
		throw new SyntaxError(`invalid rkey in space-at-uri: ${rkey}`);
	}

	return { type: 'space', spaceDid, spaceType, skey, repo, collection, rkey, fragment };
};
