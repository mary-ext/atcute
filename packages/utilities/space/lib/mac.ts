import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { type DidKeyString, type PrivateKey, parseDidKey, verifySigWithDidKey } from '@atcute/crypto';
import { type Did, type SpaceRecordUri, type SpaceRef, isDid } from '@atcute/lexicons/syntax';
import { toBase64Pad } from '@atcute/multibase';
import { encodeUtf8, equals, timingSafeEquals } from '@atcute/uint8array';

import { type Result, SpaceMacError, SpaceRepoVerificationError, SpaceSignatureError } from './errors.ts';
import {
	type SfBareItem,
	type SfDictionary,
	type SfInnerList,
	type SfItem,
	isSfByteSequence,
	isSfInnerList,
	parseDictionary,
	serializeDictionary,
	serializeInnerList,
	serializeItem,
	sfBytes,
} from './internal/sfv.ts';
import { SPACE_COMMIT_VERSION, type SpaceRepoCommit } from './repo.ts';

// #region constants & types

/** HTTP header map accepted by verification helpers (Fetch `Headers` or Node-style record) */
export type HttpHeadersLike = Headers | Record<string, string | string[] | undefined>;

/** RFC 9421 MAC profile tag for space repository commits */
export const COMMIT_MAC_PROFILE = 'atproto-space-commit';

/** RFC 9421 MAC profile tag for space records */
export const RECORD_MAC_PROFILE = 'atproto-space-record';

/** supported RFC 9421 response MAC profiles */
export type SpaceMacProfile = typeof COMMIT_MAC_PROFILE | typeof RECORD_MAC_PROFILE;

/** covered HTTP header name for each MAC profile */
export const MAC_COVERED_HEADER = {
	[COMMIT_MAC_PROFILE]: 'atproto-space-commit',
	[RECORD_MAC_PROFILE]: 'atproto-space-record',
} as const;

/** RFC 9421 signature tag for space credential proof-of-possession */
export const CREDENTIAL_SIGNATURE_TAG = 'atproto-space-credential';

/** HTTP `Authorization` scheme for space credentials */
export const SPACE_CREDENTIAL_SCHEME = 'Atproto-Space-Credential';

/** HTTP header naming the target DID of a space credential request */
export const SPACE_AUDIENCE_HEADER = 'atproto-space-audience';

/** HTTP request header used by syncers to request a response MAC */
export const MAC_REQUEST_HEADER = 'accept-signature';

const MAX_SIGNATURE_HEADER_LENGTH = 8 * 1024;

const MAC_ALG = 'hmac-sha256';
const MAC_LABEL = 'mac';
const MAC_REQUEST_PARAMS = new Set(['keyid', 'tag', 'alg']);

const CREDENTIAL_LABEL = 'sig';
const CREDENTIAL_ALG = 'ecdsa-p256-sha256';

const CREDENTIAL_COMPONENTS: SfItem[] = [
	['authorization', new Map()],
	['atproto-space-audience', new Map()],
];

const HMAC_SHA256: HmacImportParams = { name: 'HMAC', hash: 'SHA-256' };

/** parsed MAC request from an `Accept-Signature` header */
export interface MacRequest {
	readonly label: string;
	readonly keyShare: DidKeyString;
	readonly signatureParams: string;
}

/** parameters for generating response MAC headers */
export interface CreateMacParams {
	readonly label: string;
	readonly signatureParams: string;
	readonly secret: Uint8Array;
}

/** parameters for verifying a response MAC */
export interface VerifyMacOptions {
	readonly headers: HttpHeadersLike;
	readonly keyShare: DidKeyString;
	readonly secret: Uint8Array;
}

// #endregion

// #region internal RFC 9421 helpers

const isDidKey = (value: string): value is DidKeyString => {
	return value.startsWith('did:key:') && isDid(value);
};

const getHeader = (headers: HttpHeadersLike, name: string): string | string[] | null | undefined => {
	if (headers instanceof Headers) {
		return headers.get(name);
	}
	const lower = name.toLowerCase();
	const direct = headers[name] ?? headers[lower];
	if (direct !== undefined) {
		return direct;
	}
	for (const key in headers) {
		if (key.toLowerCase() === lower) {
			return headers[key];
		}
	}
	return undefined;
};

const hmacSha256 = async (
	secret: Uint8Array,
	data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> => {
	const key = await crypto.subtle.importKey('raw', secret.slice(), HMAC_SHA256, false, ['sign']);
	return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
};

const macComponents = (profile: SpaceMacProfile): SfItem[] => {
	return [[MAC_COVERED_HEADER[profile], new Map([['sf', true]])]];
};

const formatComponents = (components: SfItem[]): string => {
	return serializeInnerList([components, new Map()]);
};

const signatureBase = (
	components: SfItem[],
	values: string[],
	signatureParams: string,
): Uint8Array<ArrayBuffer> => {
	const lines: string[] = [];
	for (let i = 0; i < components.length; i++) {
		lines.push(`${serializeItem(components[i]!)}: ${values[i]!.trim()}`);
	}
	lines.push(`"@signature-params": ${signatureParams}`);
	return encodeUtf8(lines.join('\n'));
};

const membersWithTag = (members: SfDictionary, tag: string): { label: string; params: SfInnerList }[] => {
	const tagged: { label: string; params: SfInnerList }[] = [];
	for (const [label, member] of members) {
		if (isSfInnerList(member) && member[1].get('tag') === tag) {
			tagged.push({ label, params: member });
		}
	}
	return tagged;
};

const getSignatureBytes = (signatures: SfDictionary, label: string): Uint8Array<ArrayBuffer> | undefined => {
	const member = signatures.get(label);
	if (!member || isSfInnerList(member) || !isSfByteSequence(member[0]) || member[1].size !== 0) {
		return undefined;
	}
	return member[0].value;
};

const findSignature = <E extends Error>(
	inputField: string | string[] | null | undefined,
	signatureField: string | string[] | null | undefined,
	required: {
		tag: string;
		components: SfItem[];
		alg: string;
		keyId: string;
	},
	makeError: (message: string, cause?: unknown) => E,
): Result<{ signatureParams: string; signature: Uint8Array<ArrayBuffer> }, E> => {
	if (typeof inputField !== 'string' || typeof signatureField !== 'string') {
		return { ok: false, error: makeError(`missing or malformed signature headers`) };
	}

	if (
		inputField.length > MAX_SIGNATURE_HEADER_LENGTH ||
		signatureField.length > MAX_SIGNATURE_HEADER_LENGTH
	) {
		return { ok: false, error: makeError(`signature header exceeds maximum length`) };
	}

	let inputs: SfDictionary;
	let signatures: SfDictionary;
	try {
		inputs = parseDictionary(inputField);
		signatures = parseDictionary(signatureField);
	} catch (cause) {
		return { ok: false, error: makeError(`missing or malformed signature headers`, cause) };
	}

	const tagged = membersWithTag(inputs, required.tag);
	if (tagged.length > 1) {
		return {
			ok: false,
			error: makeError(`more than one signature with tag "${required.tag}"`),
		};
	}

	const entry = tagged[0];
	const signature = entry ? getSignatureBytes(signatures, entry.label) : undefined;
	if (!entry || !signature) {
		return {
			ok: false,
			error: makeError(`missing or malformed signature with tag "${required.tag}"`),
		};
	}

	const [components, parameters] = entry.params;
	const expected = formatComponents(required.components);
	if (formatComponents(components) !== expected) {
		return {
			ok: false,
			error: makeError(`signature must cover exactly ${expected}, in order`),
		};
	}

	if (parameters.has('alg') && parameters.get('alg') !== required.alg) {
		return { ok: false, error: makeError(`signature algorithm must be ${required.alg}`) };
	}

	if (parameters.has('keyid') && parameters.get('keyid') !== required.keyId) {
		return { ok: false, error: makeError(`signature keyid does not match the expected key`) };
	}

	return {
		ok: true,
		value: {
			signatureParams: serializeInnerList(entry.params),
			signature,
		},
	};
};

const bareItem = (fields: SfDictionary, key: string): SfBareItem | undefined => {
	const member = fields.get(key);
	return member && !isSfInnerList(member) ? member[0] : undefined;
};

const parseMacDictionary = (
	value: string | string[] | null | undefined,
	name: string,
): Result<SfDictionary, SpaceMacError> => {
	if (typeof value !== 'string') {
		return { ok: false, error: new SpaceMacError(`missing or malformed ${name} header`) };
	}
	if (value.length > MAX_SIGNATURE_HEADER_LENGTH) {
		return { ok: false, error: new SpaceMacError(`${name} header exceeds maximum length`) };
	}
	try {
		return { ok: true, value: parseDictionary(value) };
	} catch (cause) {
		return { ok: false, error: new SpaceMacError(`malformed ${name} header`, { cause }) };
	}
};

// #endregion

// #region response MACs (RFC 9421 hmac-sha256)

/**
 * returns the response header names a host must expose via `Access-Control-Expose-Headers` so browser syncers
 * can verify a response MAC.
 *
 * @param profile MAC profile (`'atproto-space-commit'` or `'atproto-space-record'`)
 * @returns tuple of covered header, `'signature-input'`, and `'signature'`
 */
export const macExposedHeaders = (
	profile: SpaceMacProfile,
): readonly [string, 'signature-input', 'signature'] => {
	return [MAC_COVERED_HEADER[profile], 'signature-input', 'signature'];
};

/**
 * formats the `Accept-Signature` request header asking a repo host for a response MAC.
 *
 * @param profile MAC profile (`'atproto-space-commit'` or `'atproto-space-record'`)
 * @param keyShare syncer's ephemeral P-256 `did:key` from `encapsulateSpaceMacKey`
 * @returns formatted `Accept-Signature` header value
 */
export const formatAcceptSignatureHeader = (profile: SpaceMacProfile, keyShare: DidKeyString): string => {
	const signatureParams = serializeInnerList([
		macComponents(profile),
		new Map([
			['keyid', keyShare],
			['tag', profile],
		]),
	]);
	return `${MAC_LABEL}=${signatureParams}`;
};

/**
 * parses a MAC request for `profile` from an `Accept-Signature` header. returns `ok: true, value: undefined`
 * when no request with `profile`'s tag is present.
 *
 * @param value raw `Accept-Signature` header value
 * @param profile expected MAC profile
 * @returns parsed MAC request, `undefined` if not requested, or a `SpaceMacError`
 */
export const parseAcceptSignatureHeader = (
	value: string | string[] | null | undefined,
	profile: SpaceMacProfile,
): Result<MacRequest | undefined, SpaceMacError> => {
	if (value === undefined || value === null) {
		return { ok: true, value: undefined };
	}

	const parsed = parseMacDictionary(value, 'Accept-Signature');
	if (!parsed.ok) {
		return parsed;
	}

	const tagged = membersWithTag(parsed.value, profile);
	if (tagged.length === 0) {
		return { ok: true, value: undefined };
	}
	if (tagged.length > 1) {
		return {
			ok: false,
			error: new SpaceMacError(`more than one MAC requested with tag "${profile}"`),
		};
	}

	const { label, params } = tagged[0]!;
	const [components, parameters] = params;
	const expected = formatComponents(macComponents(profile));
	if (formatComponents(components) !== expected) {
		return { ok: false, error: new SpaceMacError(`MAC must cover exactly ${expected}`) };
	}

	for (const name of parameters.keys()) {
		if (!MAC_REQUEST_PARAMS.has(name)) {
			return { ok: false, error: new SpaceMacError(`unsupported MAC parameter: ${name}`) };
		}
	}

	if (parameters.has('alg') && parameters.get('alg') !== MAC_ALG) {
		return { ok: false, error: new SpaceMacError(`MAC algorithm must be ${MAC_ALG}`) };
	}

	const keyShare = parameters.get('keyid');
	if (typeof keyShare !== 'string' || !isDidKey(keyShare)) {
		return { ok: false, error: new SpaceMacError(`missing or malformed keyid`) };
	}

	return {
		ok: true,
		value: {
			label,
			keyShare,
			signatureParams: serializeInnerList(params),
		},
	};
};

const createMacHeaders = async (
	profile: SpaceMacProfile,
	coveredHeader: string,
	params: CreateMacParams,
): Promise<{ headers: Record<string, string> }> => {
	const base = signatureBase(macComponents(profile), [coveredHeader], params.signatureParams);
	const mac = await hmacSha256(params.secret, base);

	return {
		headers: {
			[MAC_COVERED_HEADER[profile]]: coveredHeader,
			'signature-input': `${params.label}=${params.signatureParams}`,
			signature: `${params.label}=:${toBase64Pad(mac)}:`,
		},
	};
};

/**
 * creates the `Atproto-Space-Commit`, `Signature-Input`, and `Signature` response headers for a commit.
 *
 * @param commit space repository commit
 * @param params MAC request parameters and decapsulated 32-byte shared secret
 * @returns response headers record
 */
export const createCommitMacHeaders = (
	commit: SpaceRepoCommit,
	params: CreateMacParams,
): Promise<{ headers: Record<string, string> }> => {
	const header = serializeDictionary(
		new Map([
			['ver', [commit.ver, new Map()]],
			['repo', [commit.repo, new Map()]],
			['space', [commit.space, new Map()]],
			['rev', [commit.rev, new Map()]],
			['data', [sfBytes(commit.data), new Map()]],
		]),
	);
	return createMacHeaders(COMMIT_MAC_PROFILE, header, params);
};

/**
 * creates the `Atproto-Space-Record`, `Signature-Input`, and `Signature` response headers for a record.
 *
 * @param uri space record URI
 * @param cid record CID or CID string
 * @param params MAC request parameters and decapsulated 32-byte shared secret
 * @returns response headers record
 */
export const createRecordMacHeaders = (
	uri: SpaceRecordUri,
	cid: CID.Cid | string,
	params: CreateMacParams,
): Promise<{ headers: Record<string, string> }> => {
	const cidStr = typeof cid === 'string' ? cid : CID.toString(cid);
	const header = serializeDictionary(
		new Map([
			['uri', [uri, new Map()]],
			['cid', [cidStr, new Map()]],
		]),
	);
	return createMacHeaders(RECORD_MAC_PROFILE, header, params);
};

const verifyResponseMac = async (
	profile: SpaceMacProfile,
	options: VerifyMacOptions,
): Promise<Result<SfDictionary, SpaceMacError>> => {
	const components = macComponents(profile);
	const found = findSignature(
		getHeader(options.headers, 'signature-input'),
		getHeader(options.headers, 'signature'),
		{ tag: profile, components, alg: MAC_ALG, keyId: options.keyShare },
		(message, cause) => new SpaceMacError(message, { cause }),
	);
	if (!found.ok) {
		return found;
	}

	const headerName = MAC_COVERED_HEADER[profile];
	const parsedFields = parseMacDictionary(getHeader(options.headers, headerName), headerName);
	if (!parsedFields.ok) {
		return parsedFields;
	}

	// the `sf` flag covers the header re-serialized in canonical structured-field form
	const base = signatureBase(
		components,
		[serializeDictionary(parsedFields.value)],
		found.value.signatureParams,
	);
	const expectedMac = await hmacSha256(options.secret, base);
	if (!timingSafeEquals(expectedMac, found.value.signature)) {
		return { ok: false, error: new SpaceMacError(`MAC does not match`) };
	}

	return parsedFields;
};

/**
 * verifies a response's commit MAC and checks that `Atproto-Space-Commit` matches `expected`.
 *
 * @param options response headers, encapsulation key share + secret, and expected commit fields
 * @returns `ok: true` if valid, or a `SpaceMacError`
 */
export const verifyCommitResponseMac = async (
	options: VerifyMacOptions & { expected: SpaceRepoCommit },
): Promise<Result<void, SpaceMacError>> => {
	const verified = await verifyResponseMac(COMMIT_MAC_PROFILE, options);
	if (!verified.ok) {
		return verified;
	}

	const fields = verified.value;
	const { expected } = options;
	const data = bareItem(fields, 'data');

	const matches =
		bareItem(fields, 'ver') === expected.ver &&
		bareItem(fields, 'repo') === expected.repo &&
		bareItem(fields, 'space') === expected.space &&
		bareItem(fields, 'rev') === expected.rev &&
		data !== undefined &&
		isSfByteSequence(data) &&
		equals(data.value, expected.data);

	if (!matches) {
		return { ok: false, error: new SpaceMacError(`commit does not match its MAC`) };
	}

	return { ok: true, value: undefined };
};

/**
 * verifies a response's record MAC and checks that `Atproto-Space-Record` matches `expected`.
 *
 * @param options response headers, encapsulation key share + secret, and expected `uri` and `cid`
 * @returns `ok: true` if valid, or a `SpaceMacError`
 */
export const verifyRecordResponseMac = async (
	options: VerifyMacOptions & { expected: { uri: SpaceRecordUri; cid: CID.Cid | string } },
): Promise<Result<void, SpaceMacError>> => {
	const verified = await verifyResponseMac(RECORD_MAC_PROFILE, options);
	if (!verified.ok) {
		return verified;
	}

	const fields = verified.value;
	const expectedCid =
		typeof options.expected.cid === 'string' ? options.expected.cid : CID.toString(options.expected.cid);

	if (bareItem(fields, 'uri') !== options.expected.uri || bareItem(fields, 'cid') !== expectedCid) {
		return { ok: false, error: new SpaceMacError(`record does not match its MAC`) };
	}

	return { ok: true, value: undefined };
};

/**
 * verifies a space repository commit's identity (`ver`, `space`, `repo`) and its response MAC.
 *
 * @param commit commit to verify
 * @param options expected `space` and `repo`, plus response headers and encapsulation key share + secret
 * @returns `ok: true` if valid, or a verification/MAC error
 */
export const verifyCommit = async (
	commit: SpaceRepoCommit,
	options: VerifyMacOptions & { space: SpaceRef; repo: Did },
): Promise<Result<void, SpaceRepoVerificationError | SpaceMacError>> => {
	if (commit.ver !== SPACE_COMMIT_VERSION) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`unsupported commit version: ${String(commit.ver)}`),
		};
	}
	if (commit.repo !== options.repo) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`commit is for another repo: ${commit.repo}`),
		};
	}
	if (commit.space !== options.space) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`commit is for another space: ${commit.space}`),
		};
	}

	return verifyCommitResponseMac({ ...options, expected: commit });
};

/**
 * verifies a `getRecord` response against its MAC and re-hashes its value to verify the CID.
 *
 * @param record record response containing `uri`, `cid`, and `value`
 * @param options expected `uri`, response headers, and encapsulation key share + secret
 * @returns `ok: true` if valid, or a verification/MAC error
 */
export const verifyRecord = async (
	record: { uri: string; cid: string; value: Record<string, unknown> },
	options: VerifyMacOptions & { uri: SpaceRecordUri },
): Promise<Result<void, SpaceRepoVerificationError | SpaceMacError>> => {
	if (record.uri !== options.uri) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`record is not the one requested: ${record.uri}`),
		};
	}

	let cid: CID.Cid;
	try {
		cid = CID.fromString(record.cid);
		if (cid.codec !== CID.CODEC_DCBOR) {
			return {
				ok: false,
				error: new SpaceRepoVerificationError(`invalid record cid: ${record.cid}`),
			};
		}
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`invalid record cid: ${record.cid}`, { cause }),
		};
	}

	const macResult = await verifyRecordResponseMac({
		...options,
		expected: { uri: options.uri, cid },
	});
	if (!macResult.ok) {
		return macResult;
	}

	const valueCid = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(record.value));
	if (!CID.equals(valueCid, cid)) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`record value does not match its cid`),
		};
	}

	return { ok: true, value: undefined };
};

// #endregion

// #region space credential PoP (RFC 9421 ecdsa-p256-sha256)

/**
 * formats the `Authorization` header value for a space credential JWT.
 *
 * @param token compact JWS space credential
 * @returns `Atproto-Space-Credential <token>` header value
 */
export const formatSpaceCredentialAuth = (token: string): string => {
	return `${SPACE_CREDENTIAL_SCHEME} ${token}`;
};

const SPACE_CREDENTIAL_SCHEME_LOWER = SPACE_CREDENTIAL_SCHEME.toLowerCase();

/**
 * parses an `Authorization` header using the `Atproto-Space-Credential` scheme (case-insensitive per RFC 9110)
 * and returns the raw credential JWT, or `undefined` if absent or another scheme.
 *
 * @param authorization raw `Authorization` header value
 * @returns compact JWS token, or `undefined`
 */
export const parseSpaceCredentialAuth = (authorization: string | null | undefined): string | undefined => {
	if (typeof authorization !== 'string') {
		return undefined;
	}

	const spaceIdx = authorization.indexOf(' ');
	if (spaceIdx === -1) {
		return undefined;
	}

	const scheme = authorization.slice(0, spaceIdx);
	if (scheme.toLowerCase() !== SPACE_CREDENTIAL_SCHEME_LOWER) {
		return undefined;
	}

	const token = authorization.slice(spaceIdx + 1);
	if (!token || token.includes(' ')) {
		return undefined;
	}

	return token;
};

/**
 * checks whether `keyId` is a valid P-256 `did:key`.
 *
 * @param keyId key identifier string to check
 * @returns `true` if `keyId` is a P-256 `did:key`
 */
export const isP256DidKey = (keyId: string): keyId is DidKeyString => {
	try {
		return parseDidKey(keyId).type === 'p256';
	} catch {
		return false;
	}
};

/**
 * creates the `Authorization`, `Atproto-Space-Audience`, `Signature-Input`, and `Signature`
 * proof-of-possession headers for a request authenticated with a space credential.
 *
 * @param options `authorization` header value, target `audience` DID, and P-256 `keypair` bound to the
 *   credential
 * @returns headers record ready to attach to a request
 * @throws {SpaceSignatureError} if `keypair` is not a P-256 key
 */
export const createCredentialPopHeaders = async (options: {
	authorization: string;
	audience: Did;
	keypair: PrivateKey;
}): Promise<{ headers: Record<string, string> }> => {
	const didKey = await options.keypair.exportPublicKey('did');
	if (!isP256DidKey(didKey)) {
		throw new SpaceSignatureError(`signature key must be a P-256 did:key`);
	}

	const signatureInput = serializeInnerList([
		CREDENTIAL_COMPONENTS,
		new Map([['tag', CREDENTIAL_SIGNATURE_TAG]]),
	]);
	const base = signatureBase(
		CREDENTIAL_COMPONENTS,
		[options.authorization, options.audience],
		signatureInput,
	);
	const signature = await options.keypair.sign(base);

	return {
		headers: {
			authorization: options.authorization,
			'atproto-space-audience': options.audience,
			'signature-input': `${CREDENTIAL_LABEL}=${signatureInput}`,
			signature: `${CREDENTIAL_LABEL}=:${toBase64Pad(signature)}:`,
		},
	};
};

/**
 * verifies the RFC 9421 proof-of-possession signature on a request authenticated with a space credential.
 *
 * @param headers incoming request headers
 * @param keyId P-256 `did:key` from the verified credential's `cnf.kid`
 * @returns `ok: true` if valid, or a `SpaceSignatureError`
 */
export const verifyCredentialPopHeaders = async (
	headers: HttpHeadersLike,
	keyId: string,
): Promise<Result<void, SpaceSignatureError>> => {
	const authorization = getHeader(headers, 'authorization');
	if (typeof authorization !== 'string' || !authorization) {
		return {
			ok: false,
			error: new SpaceSignatureError(`missing or malformed "authorization" field`),
		};
	}

	const audience = getHeader(headers, 'atproto-space-audience');
	if (typeof audience !== 'string' || !audience) {
		return {
			ok: false,
			error: new SpaceSignatureError(`missing or malformed "atproto-space-audience" field`),
		};
	}

	const found = findSignature(
		getHeader(headers, 'signature-input'),
		getHeader(headers, 'signature'),
		{
			tag: CREDENTIAL_SIGNATURE_TAG,
			components: CREDENTIAL_COMPONENTS,
			alg: CREDENTIAL_ALG,
			keyId,
		},
		(message, cause) => new SpaceSignatureError(message, { cause }),
	);
	if (!found.ok) {
		return found;
	}

	if (!isP256DidKey(keyId)) {
		return { ok: false, error: new SpaceSignatureError(`signature key must be a P-256 did:key`) };
	}

	const base = signatureBase(CREDENTIAL_COMPONENTS, [authorization, audience], found.value.signatureParams);
	const valid =
		found.value.signature.length === 64 &&
		(await verifySigWithDidKey(keyId, found.value.signature, base, {
			jwtAlg: 'ES256',
			allowMalleableSig: true,
		}).catch(() => false));

	if (!valid) {
		return { ok: false, error: new SpaceSignatureError(`invalid HTTP message signature`) };
	}

	return { ok: true, value: undefined };
};

// #endregion
