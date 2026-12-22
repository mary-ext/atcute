import { describe, expect, it } from 'vitest';

import { expectIssues, expectValid } from '../_test-util/validation.ts';

import * as v from './index.ts';

const BLOB = {
	$type: 'blob',
	ref: { $link: 'bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a' },
	mimeType: 'image/png',
	size: 1024,
};

const LEGACY_BLOB = {
	cid: 'bafkreidjmlrsggn2shrihfyp4iwlmxdp4dso7iqbkhfrpq6ahm22obop34',
	mimeType: 'image/jpeg',
};

const STRICT: v.ValidationOptions = { strict: true };

describe('blob()', () => {
	it('accepts blobs', () => {
		expectValid(v.blob(), BLOB);
		expectValid(v.blob(), BLOB, STRICT);
	});

	it('converts legacy blobs, unless strict', () => {
		expect(v.parse(v.blob(), LEGACY_BLOB)).toEqual({
			$type: 'blob',
			mimeType: LEGACY_BLOB.mimeType,
			ref: { $link: LEGACY_BLOB.cid },
			size: -1,
		});

		expect(v.is(v.blob(), LEGACY_BLOB)).toBe(true);
		expect(v.is(v.blob(), LEGACY_BLOB, STRICT)).toBe(false);
	});

	it.each([
		['another type', 123],
		['unknown fields', { ...BLOB, extra: 'hello' }],
		['unknown fields on a legacy blob', { ...LEGACY_BLOB, extra: 'hello' }],
		['an invalid CID', { ...BLOB, ref: { $link: '' } }],
	])('rejects %s', (_name, input) => {
		expectIssues(v.blob(), input, [{ code: 'invalid_type', expected: 'blob', path: [] }]);
	});
});

describe('blob constraints', () => {
	it('limits the size', () => {
		const schema = v.constrain(v.blob(), [v.blobSize(1024)]);
		const oversized = { ...BLOB, size: 1025 };

		expectValid(schema, BLOB, STRICT);
		expectIssues(schema, oversized, [{ code: 'invalid_blob_size', maxSize: 1024, path: [] }], STRICT);
	});

	it.each([
		[['image/png', 'image/jpeg'], 'image/png', true],
		[['image/png', 'image/jpeg'], 'video/mp4', false],
		[['image/*'], 'image/jpeg', true],
		[['image/*'], 'video/mp4', false],
		[['*/*'], 'video/mp4', true],
		[['image/PNG'], 'image/png', true],
		[['image/png'], 'image/PNG', true],
	])('given %j, decides whether to accept %s: %s', (accept, mimeType, accepted) => {
		const schema = v.constrain(v.blob(), [v.blobAccept(accept)]);
		const blob = { ...BLOB, mimeType };

		if (accepted) {
			expectValid(schema, blob, STRICT);
		} else {
			expectIssues(schema, blob, [{ code: 'invalid_blob_mime_type', accept, path: [] }], STRICT);
		}
	});

	it('applies every constraint, but only when strict', () => {
		const schema = v.constrain(v.blob(), [v.blobSize(1024), v.blobAccept(['image/*'])]);

		for (const input of [
			{ ...BLOB, size: 4096 },
			{ ...BLOB, mimeType: 'video/mp4' },
		]) {
			expect(v.is(schema, input, STRICT)).toBe(false);
			expect(v.is(schema, input)).toBe(true);
		}
	});
});
