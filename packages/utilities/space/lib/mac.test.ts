import { createHmac } from 'node:crypto';

import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { type DidKeyString, P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { Did, SpaceRecordUri, SpaceRef } from '@atcute/lexicons/syntax';
import { fromBase64Pad, toBase64Pad } from '@atcute/multibase';
import { randomBytes } from '@atcute/uint8array';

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

describe('RFC 9421 space credential PoP', () => {
	const AUTHORIZATION = formatSpaceCredentialAuth('credential.jwt.token');
	const AUDIENCE: Did = 'did:example:repo';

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
