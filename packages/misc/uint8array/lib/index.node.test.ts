import { describe, expect, it, vi } from 'vitest';

// workerd's `nodejs_compat` Buffer takes a missing `utf8Write` length to be the whole buffer rather
// than what's left past the offset, and throws a RangeError. mimic it before the node entrypoint
// captures the method, so that entrypoint is held to what it needs to run there
vi.hoisted(() => {
	const utf8Write = Buffer.prototype.utf8Write;

	Buffer.prototype.utf8Write = function (
		this: Buffer,
		str: string,
		offset: number = 0,
		length: number = this.length,
	) {
		if (length > this.length - offset) {
			throw new RangeError(`length ${length} is out of range`);
		}

		return utf8Write.call(this, str, offset, length);
	};
});

import { decodeUtf8From, encodeUtf8Into } from './index.node.ts';

describe('encodeUtf8Into', () => {
	it('writes past an offset without a length', () => {
		const buffer = new Uint8Array(16);

		expect(encodeUtf8Into(buffer, 'héllo', 3)).toBe(6);
		expect(decodeUtf8From(buffer, 3, 6)).toBe('héllo');
	});

	it('writes from the start without an offset', () => {
		const buffer = new Uint8Array(16);

		expect(encodeUtf8Into(buffer, 'héllo')).toBe(6);
		expect(decodeUtf8From(buffer, 0, 6)).toBe('héllo');
	});

	it('stops at the given length', () => {
		const buffer = new Uint8Array(16);

		expect(encodeUtf8Into(buffer, 'hello', 2, 3)).toBe(3);
		expect(decodeUtf8From(buffer, 2, 3)).toBe('hel');
		expect(buffer[5]).toBe(0);
	});
});
