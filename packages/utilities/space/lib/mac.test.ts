import { createHmac, createPrivateKey, sign } from 'node:crypto';

import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { type DidKeyString, P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { Did, SpaceRecordUri, SpaceRef } from '@atcute/lexicons/syntax';
import { fromBase64Pad, toBase64Pad } from '@atcute/multibase';
import { encodeUtf8, randomBytes } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { SpaceMacError, SpaceRepoVerificationError, SpaceSignatureError } from './errors.ts';
import {
	COMMIT_MAC_PROFILE,
	RECORD_MAC_PROFILE,
	createCommitMacHeaders,
	createCredentialPopHeaders,
	createRecordMacHeaders,
	formatMacRequest,
	formatSpaceCredentialAuth,
	macExposedHeaders,
	parseMacRequest,
	parseSpaceCredentialAuth,
	verifyCommit,
	verifyCredentialPopHeaders,
	verifyRecord,
} from './mac.ts';
import type { SpaceRepoCommit } from './repo.ts';

const KEY_SHARE: DidKeyString = 'did:key:zDnaExample';
const SPACE: SpaceRef = 'at:space/did:example:space/app.bsky.group/test';
const REPO: Did = 'did:example:alice';
const URI: SpaceRecordUri = `${SPACE}/${REPO}/app.bsky.feed.post/1`;

const RECORD_A = { text: 'hello' };
const RECORD_B = { text: 'world' };
const CID_A = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(RECORD_A));
const CID_B = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(RECORD_B));

const commit: SpaceRepoCommit = {
	ver: 1,
	space: SPACE,
	repo: REPO,
	rev: '3kbcq3p7ad400',
	data: new Uint8Array(32).fill(1),
};

const secret = randomBytes(32);

const hmacB64 = (base: string): string => {
	return createHmac('sha256', secret).update(base).digest('base64');
};

describe('RFC 9421 response MACs', () => {
	const commitReq = formatMacRequest(COMMIT_MAC_PROFILE, KEY_SHARE);
	const commitParams = commitReq.slice('mac='.length);

	it('formats and parses Accept-Signature headers', () => {
		expect(commitReq).toBe(`mac=("atproto-space-commit";sf);keyid="${KEY_SHARE}";tag="atproto-space-commit"`);
		expect(formatMacRequest(RECORD_MAC_PROFILE, KEY_SHARE)).toBe(
			`mac=("atproto-space-record";sf);keyid="${KEY_SHARE}";tag="atproto-space-record"`,
		);

		expect(parseMacRequest(commitReq, COMMIT_MAC_PROFILE)).toEqual({
			label: 'mac',
			keyShare: KEY_SHARE,
			signatureParams: commitParams,
		});

		expect(
			parseMacRequest(`other=("content-digest");tag="other", m=${commitParams}`, COMMIT_MAC_PROFILE),
		).toEqual({
			label: 'm',
			keyShare: KEY_SHARE,
			signatureParams: commitParams,
		});

		expect(parseMacRequest(undefined, COMMIT_MAC_PROFILE)).toBeUndefined();

		expect(macExposedHeaders(COMMIT_MAC_PROFILE)).toEqual([
			'atproto-space-commit',
			'signature-input',
			'signature',
		]);
		expect(macExposedHeaders(RECORD_MAC_PROFILE)).toEqual([
			'atproto-space-record',
			'signature-input',
			'signature',
		]);

		// rejects oversized Accept-Signature header (> 8 KiB)
		expect(() => parseMacRequest('a'.repeat(8193), COMMIT_MAC_PROFILE)).toThrow(SpaceMacError);
	});

	it('creates and verifies commit MAC headers', async () => {
		const parsed = parseMacRequest(`sig1=${commitParams}`, COMMIT_MAC_PROFILE);
		expect(parsed).toBeDefined();
		if (!parsed) {
			return;
		}

		const { headers } = await createCommitMacHeaders(commit, { ...parsed, secret });
		const covered = `ver=1, repo="${REPO}", space="${SPACE}", rev="3kbcq3p7ad400", data=:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=:`;
		const base = `"atproto-space-commit";sf: ${covered}\n"@signature-params": ${commitParams}`;

		expect(headers).toEqual({
			'atproto-space-commit': covered,
			'signature-input': `sig1=${commitParams}`,
			signature: `sig1=:${hmacB64(base)}:`,
		});

		await expect(
			verifyCommit(commit, {
				space: SPACE,
				repo: REPO,
				headers: new Headers(headers),
				keyShare: KEY_SHARE,
				secret,
			}),
		).resolves.toBeUndefined();

		// ignores insignificant whitespace in covered structured field
		const wsHeaders = new Headers(headers);
		wsHeaders.set('atproto-space-commit', covered.replaceAll(', ', ',   '));
		await expect(
			verifyCommit(commit, {
				space: SPACE,
				repo: REPO,
				headers: wsHeaders,
				keyShare: KEY_SHARE,
				secret,
			}),
		).resolves.toBeUndefined();

		// rejects wrong secret
		await expect(
			verifyCommit(commit, {
				space: SPACE,
				repo: REPO,
				headers: new Headers(headers),
				keyShare: KEY_SHARE,
				secret: randomBytes(32),
			}),
		).rejects.toThrow(SpaceMacError);

		// rejects mismatched commit field
		await expect(
			verifyCommit(
				{ ...commit, rev: '3kbcq3p7ad401' },
				{
					space: SPACE,
					repo: REPO,
					headers: new Headers(headers),
					keyShare: KEY_SHARE,
					secret,
				},
			),
		).rejects.toThrow(SpaceMacError);
	});

	it('creates and verifies record MAC headers and record CID', async () => {
		const req = parseMacRequest(formatMacRequest(RECORD_MAC_PROFILE, KEY_SHARE), RECORD_MAC_PROFILE);
		expect(req).toBeDefined();
		if (!req) {
			return;
		}

		const { headers } = await createRecordMacHeaders(URI, CID_A, { ...req, secret });
		expect(headers['atproto-space-record']).toBe(`uri="${URI}", cid="${CID.toString(CID_A)}"`);

		await expect(
			verifyRecord(
				{ uri: URI, cid: CID.toString(CID_A), value: RECORD_A },
				{ uri: URI, headers: new Headers(headers), keyShare: KEY_SHARE, secret },
			),
		).resolves.toBeUndefined();

		// tampered record value fails CID match
		await expect(
			verifyRecord(
				{ uri: URI, cid: CID.toString(CID_A), value: RECORD_B },
				{ uri: URI, headers: new Headers(headers), keyShare: KEY_SHARE, secret },
			),
		).rejects.toThrow(SpaceRepoVerificationError);

		// wrong CID fails MAC match
		await expect(
			verifyRecord(
				{ uri: URI, cid: CID.toString(CID_B), value: RECORD_B },
				{ uri: URI, headers: new Headers(headers), keyShare: KEY_SHARE, secret },
			),
		).rejects.toThrow(SpaceMacError);
	});
});

describe('parseMacRequest()', () => {
	const COVERED = `("${COMMIT_MAC_PROFILE}";sf)`;
	const KEY_ID = `keyid="${KEY_SHARE}"`;
	const TAG = `tag="${COMMIT_MAC_PROFILE}"`;

	it.each([
		['naming the algorithm', `mac=${COVERED};${KEY_ID};${TAG};alg="hmac-sha256"`],
		['with its parameters in another order', `mac=${COVERED};${TAG};${KEY_ID}`],
	])('accepts a request %s', (_name, header) => {
		expect(parseMacRequest(header, COMMIT_MAC_PROFILE)).toEqual({
			label: 'mac',
			keyShare: KEY_SHARE,
			signatureParams: header.slice('mac='.length),
		});
	});

	it.each([
		['an empty header', ''],
		['a request for another profile', formatMacRequest(RECORD_MAC_PROFILE, KEY_SHARE)],
		['a tag which is not a string', `mac=${COVERED};${KEY_ID};tag=${COMMIT_MAC_PROFILE}`],
		['a member which is not a list', `mac="${COMMIT_MAC_PROFILE}";${KEY_ID};${TAG}`],
	])('ignores %s', (_name, header) => {
		expect(parseMacRequest(header, COMMIT_MAC_PROFILE)).toBeUndefined();
	});

	it.each([
		['is malformed', '???', /malformed/],
		['is made twice', `a=${COVERED};${KEY_ID};${TAG}, b=${COVERED};${KEY_ID};${TAG}`, /more than one/],
		['covers another header', `mac=("${RECORD_MAC_PROFILE}";sf);${KEY_ID};${TAG}`, /must cover/],
		['covers the header as is', `mac=("${COMMIT_MAC_PROFILE}");${KEY_ID};${TAG}`, /must cover/],
		['covers more', `mac=("${COMMIT_MAC_PROFILE}";sf "date");${KEY_ID};${TAG}`, /must cover/],
		['asks for a nonce', `mac=${COVERED};${KEY_ID};${TAG};nonce="abc"`, /unsupported MAC parameter: nonce/],
		['wants another algorithm', `mac=${COVERED};${KEY_ID};${TAG};alg="ed25519"`, /algorithm must be/],
		[
			'has an algorithm which is not a string',
			`mac=${COVERED};${KEY_ID};${TAG};alg=hmac-sha256`,
			/algorithm/,
		],
		['has no key', `mac=${COVERED};${TAG}`, /keyid/],
		['has a key which is not a string', `mac=${COVERED};keyid=abc;${TAG}`, /keyid/],
		['has a key which is not a did:key', `mac=${COVERED};keyid="did:example:a";${TAG}`, /keyid/],
	])('rejects a request which %s', (_name, header, message) => {
		const parse = () => parseMacRequest(header, COMMIT_MAC_PROFILE);

		expect(parse).toThrow(SpaceMacError);
		expect(parse).toThrow(message);
	});
});

type Tamper = (headers: Record<string, string>) => Record<string, string>;

const without = (name: string): Tamper => {
	return (headers) => Object.fromEntries(Object.entries(headers).filter(([key]) => key !== name));
};

const replaceIn = (name: string, search: string, replacement: string): Tamper => {
	return (headers) => ({ ...headers, [name]: headers[name]!.replace(search, replacement) });
};

describe('MAC verification', () => {
	const INPUT = 'signature-input';

	/** signs `commit` the way a host does, then alters the response headers */
	const verifyTampered = async (tamper: Tamper) => {
		const request = parseMacRequest(formatMacRequest(COMMIT_MAC_PROFILE, KEY_SHARE), COMMIT_MAC_PROFILE)!;
		const { headers } = await createCommitMacHeaders(commit, { ...request, secret });

		await verifyCommit(commit, {
			space: SPACE,
			repo: REPO,
			headers: tamper(headers),
			keyShare: KEY_SHARE,
			secret,
		});
	};

	it('finds the MAC by its tag, whatever its label', async () => {
		await verifyTampered((headers) => ({
			...headers,
			[INPUT]: `other=("date");tag="other", ${headers[INPUT]!.replace('mac=', 'm=')}`,
			signature: `other=:AAAA:, ${headers.signature!.replace('mac=', 'm=')}`,
		}));
	});

	it.each<[name: string, tamper: Tamper, message: RegExp]>([
		['no signature', without('signature'), /missing or malformed signature/],
		['no signature input', without(INPUT), /missing or malformed signature/],
		['no covered header', without(COMMIT_MAC_PROFILE), /missing or malformed atproto/],
		[
			'a signature with parameters',
			(h) => ({ ...h, signature: `${h.signature};a=1` }),
			/malformed signature/,
		],
		['another tag', replaceIn(INPUT, `tag="${COMMIT_MAC_PROFILE}"`, 'tag="other"'), /malformed signature/],
		[
			'two MACs',
			(h) => ({ ...h, [INPUT]: `${h[INPUT]}, ${h[INPUT]!.replace('mac=', 'b=')}` }),
			/more than one signature/,
		],
		['the header covered as is', replaceIn(INPUT, ';sf', ''), /must cover exactly/],
		['another algorithm', (h) => ({ ...h, [INPUT]: `${h[INPUT]};alg="ed25519"` }), /algorithm must be/],
		['another key', replaceIn(INPUT, KEY_SHARE, 'did:key:zDnaOther'), /keyid does not match/],
		['parameters which were not signed', (h) => ({ ...h, [INPUT]: `${h[INPUT]};a=1` }), /MAC does not match/],
		['a changed header', replaceIn(COMMIT_MAC_PROFILE, 'ver=1', 'ver=2'), /MAC does not match/],
	])('rejects a response with %s', async (_name, tamper, message) => {
		const verified = verifyTampered(tamper);

		await expect(verified).rejects.toThrow(SpaceMacError);
		await expect(verified).rejects.toThrow(message);
	});

	const options = { headers: {}, keyShare: KEY_SHARE, secret };

	it.each([
		['of another version', { ver: 2 }, /unsupported commit version/],
		['of another space', { space: 'at:space/did:example:space/app.bsky.group/other' }, /for another space/],
		['of another repo', { repo: 'did:example:bob' }, /for another repo/],
	])('rejects a commit %s', async (_name, fields, message) => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		const other = { ...commit, ...fields } as SpaceRepoCommit;

		await expect(verifyCommit(other, { ...options, space: SPACE, repo: REPO })).rejects.toThrow(message);
	});

	it.each([
		['another record', { uri: `${SPACE}/${REPO}/app.bsky.feed.post/2` }, /not the one requested/],
		['a malformed CID', { cid: 'nope' }, /invalid record cid/],
		[
			'the CID of a blob',
			{ cid: CID.toString(CID.createSync(CID.CODEC_RAW, Uint8Array.of(1))) },
			/invalid record cid/,
		],
	])('rejects %s', async (_name, fields, message) => {
		const record = { uri: URI, cid: CID.toString(CID_A), value: RECORD_A, ...fields };

		await expect(verifyRecord(record, { ...options, uri: URI })).rejects.toThrow(message);
	});
});

describe('RFC 9421 space credential PoP', () => {
	const AUTHORIZATION = formatSpaceCredentialAuth('credential.jwt.token');
	const AUDIENCE: Did = 'did:example:repo';

	const signatureBase = (params: string): Uint8Array => {
		return encodeUtf8(
			`"authorization": ${AUTHORIZATION}\n"atproto-space-audience": ${AUDIENCE}\n"@signature-params": ${params}`,
		);
	};

	/** verifies a signature made over these parameters */
	const verifySigned = async (
		createParams: (keyId: string) => string,
		toInput = (params: string) => `sig=${params}`,
	) => {
		const key = await P256PrivateKeyExportable.createKeypair();
		const keyId = await key.exportPublicKey('did');
		const params = createParams(keyId);

		await verifyCredentialPopHeaders(
			{
				authorization: AUTHORIZATION,
				'atproto-space-audience': AUDIENCE,
				'signature-input': toInput(params),
				signature: `sig=:${toBase64Pad(await key.sign(signatureBase(params)))}:`,
			},
			keyId,
		);
	};

	describe('signature parameters', () => {
		const COVERED = '("authorization" "atproto-space-audience")';
		const TAG = 'tag="atproto-space-credential"';

		it.each<[name: string, createParams: (keyId: string) => string]>([
			['the algorithm', () => `${COVERED};${TAG};alg="ecdsa-p256-sha256"`],
			['the key', (keyId) => `${COVERED};${TAG};keyid="${keyId}"`],
			['anything else', () => `${COVERED};created=1700000000;${TAG}`],
		])('may name %s', async (_name, createParams) => {
			await verifySigned(createParams);
		});

		it.each<[name: string, params: string, message: RegExp]>([
			['no tag', COVERED, /malformed signature/],
			['another tag', `${COVERED};tag="other"`, /malformed signature/],
			['less covered', `("authorization");${TAG}`, /must cover exactly/],
			['another order', `("atproto-space-audience" "authorization");${TAG}`, /in order/],
			['another algorithm', `${COVERED};${TAG};alg="ed25519"`, /algorithm must be/],
			['another key', `${COVERED};${TAG};keyid="did:key:zDnaOther"`, /keyid does not match/],
		])('rejects %s', async (_name, params, message) => {
			const verified = verifySigned(() => params);

			await expect(verified).rejects.toThrow(SpaceSignatureError);
			await expect(verified).rejects.toThrow(message);
		});

		it('rejects two signatures with the same tag', async () => {
			const verified = verifySigned(
				() => `${COVERED};${TAG}`,
				(params) => `sig=${params}, b=${params}`,
			);

			await expect(verified).rejects.toThrow(/more than one signature/);
		});
	});

	it('rejects a DER signature', async () => {
		const key = await P256PrivateKeyExportable.createKeypair();
		const { headers } = await createCredentialPopHeaders({
			authorization: AUTHORIZATION,
			audience: AUDIENCE,
			keypair: key,
		});

		const base = signatureBase(headers['signature-input']!.slice('sig='.length));
		const der = sign('sha256', base, {
			key: createPrivateKey({ key: await key.exportPrivateKey('jwk'), format: 'jwk' }),
		});

		await expect(
			verifyCredentialPopHeaders(
				{ ...headers, signature: `sig=:${toBase64Pad(der)}:` },
				await key.exportPublicKey('did'),
			),
		).rejects.toThrow(/invalid HTTP message signature/);
	});

	it('signs and verifies space credential PoP headers', async () => {
		const key = await P256PrivateKeyExportable.createKeypair();
		const keyId = await key.exportPublicKey('did');

		const { headers } = await createCredentialPopHeaders({
			authorization: AUTHORIZATION,
			audience: AUDIENCE,
			keypair: key,
		});

		expect(headers.authorization).toBe(AUTHORIZATION);
		expect(headers['atproto-space-audience']).toBe(AUDIENCE);
		expect(headers['signature-input']).toBe(
			'sig=("authorization" "atproto-space-audience");tag="atproto-space-credential"',
		);

		await expect(verifyCredentialPopHeaders(new Headers(headers), keyId)).resolves.toBeUndefined();

		// accepts high-S P-256 signatures
		const sigBytes = fromBase64Pad(headers.signature!.slice('sig=:'.length, -1));
		const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
		let s = 0n;
		for (let i = 32; i < 64; i++) {
			s = (s << 8n) | BigInt(sigBytes[i]!);
		}
		let highS = P256_ORDER - s;
		for (let i = 63; i >= 32; i--) {
			sigBytes[i] = Number(highS & 0xffn);
			highS >>= 8n;
		}
		const highSHeaders = { ...headers, signature: `sig=:${toBase64Pad(sigBytes)}:` };
		await expect(verifyCredentialPopHeaders(highSHeaders, keyId)).resolves.toBeUndefined();

		// rejects tampered audience
		const tampered = { ...headers, 'atproto-space-audience': 'did:example:other' };
		await expect(verifyCredentialPopHeaders(tampered, keyId)).rejects.toThrow(SpaceSignatureError);
	});

	it('parses Atproto-Space-Credential Authorization headers case-insensitively', () => {
		expect(parseSpaceCredentialAuth('Atproto-Space-Credential a.b.c')).toBe('a.b.c');
		expect(parseSpaceCredentialAuth('atproto-space-credential a.b.c')).toBe('a.b.c');
		expect(parseSpaceCredentialAuth('Bearer a.b.c')).toBeUndefined();
		expect(parseSpaceCredentialAuth('Atproto-Space-Credential')).toBeUndefined();
		expect(parseSpaceCredentialAuth('Atproto-Space-Credential a b')).toBeUndefined();
		expect(parseSpaceCredentialAuth(undefined)).toBeUndefined();
	});

	it('rejects non-P-256 keys', async () => {
		const k256 = await Secp256k1PrivateKeyExportable.createKeypair();
		await expect(
			createCredentialPopHeaders({
				authorization: AUTHORIZATION,
				audience: AUDIENCE,
				keypair: k256,
			}),
		).rejects.toThrow(/P-256/);
	});
});
