import { encode, fromBytes } from '@atcute/cbor';
import {
	P256PrivateKeyExportable,
	type PrivateKeyExportable,
	Secp256k1PrivateKeyExportable,
} from '@atcute/crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { signLabel, verifyLabel } from './label.ts';

const DID = 'did:plc:labeler';
const POST = 'at://did:plc:alice/app.bsky.feed.post/1';
const CID = 'bafyreidwaivazkwu67xztlmuobx35hs2lnfh3kolmgfmucldvhd3sgzcqi';
const CTS = '2026-02-22T00:00:00.000Z';

let p256: PrivateKeyExportable;
let secp256k1: PrivateKeyExportable;

beforeAll(async () => {
	p256 = await P256PrivateKeyExportable.createKeypair();
	secp256k1 = await Secp256k1PrivateKeyExportable.createKeypair();
});

describe('signLabel()', () => {
	it('signs the label as it is sent, without its signature', async () => {
		const exp = '2026-03-22T00:00:00.000Z';
		const { sig, ...label } = await signLabel(
			DID,
			{ uri: POST, cid: CID, val: 'spam', neg: true, cts: CTS, exp },
			p256,
		);

		expect(label).toEqual({ ver: 1, src: DID, uri: POST, cid: CID, val: 'spam', neg: true, cts: CTS, exp });
		await expect(p256.verify(fromBytes(sig), encode(label))).resolves.toBe(true);
	});

	it.each([
		['null', { cid: null, neg: null, exp: null }],
		['empty', { cid: '', neg: 0, exp: '' }],
		['false', { neg: false }],
	])('leaves out fields that are %s', async (_name, fields) => {
		const { sig, ...label } = await signLabel(DID, { uri: POST, val: 'spam', cts: CTS, ...fields }, p256);

		const expected = { ver: 1, src: DID, uri: POST, val: 'spam', cts: CTS };
		expect(encode(label)).toEqual(encode(expected));
		await expect(p256.verify(fromBytes(sig), encode(expected))).resolves.toBe(true);
	});
});

describe('verifyLabel()', () => {
	it('verifies signatures from either type of key', async () => {
		for (const key of [p256, secp256k1]) {
			const label = await signLabel(DID, { uri: POST, val: 'spam', cts: CTS }, key);
			await expect(verifyLabel(label, key)).resolves.toBe(true);
		}
	});

	it('ignores fields that are not part of a label', async () => {
		const label = await signLabel(DID, { uri: POST, val: 'spam', cts: CTS }, p256);
		const received = { $type: 'com.atproto.label.defs#label' as const, ...label, extra: true };

		await expect(verifyLabel(received, p256)).resolves.toBe(true);
	});

	it('rejects labels that were changed, signed by someone else, or not signed', async () => {
		const label = await signLabel(DID, { uri: POST, val: 'spam', cts: CTS }, p256);
		const other = await P256PrivateKeyExportable.createKeypair();

		await expect(verifyLabel({ ...label, val: 'rude' }, p256)).resolves.toBe(false);
		await expect(verifyLabel({ ...label, neg: true }, p256)).resolves.toBe(false);
		await expect(verifyLabel({ ...label, src: 'did:plc:other' }, p256)).resolves.toBe(false);
		await expect(verifyLabel(label, other)).resolves.toBe(false);
		await expect(verifyLabel({ ...label, sig: undefined }, p256)).resolves.toBe(false);
	});
});
