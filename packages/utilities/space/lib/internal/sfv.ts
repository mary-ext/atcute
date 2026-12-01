// minimal RFC 9651 structured field values parser & serializer for RFC 9421 headers.

import { fromBase64, fromBase64Pad, toBase64Pad } from '@atcute/multibase';

export interface SfByteSequence {
	readonly type: 'bytes';
	readonly value: Uint8Array<ArrayBuffer>;
}

export interface SfToken {
	readonly type: 'token';
	readonly value: string;
}

export type SfBareItem = number | string | boolean | SfToken | SfByteSequence;
export type SfParameters = Map<string, SfBareItem>;
export type SfItem = [value: SfBareItem, params: SfParameters];
export type SfInnerList = [items: SfItem[], params: SfParameters];
export type SfMember = SfItem | SfInnerList;
export type SfDictionary = Map<string, SfMember>;

export const sfBytes = (value: Uint8Array): SfByteSequence => {
	return { type: 'bytes', value: value.slice() };
};

export const isSfByteSequence = (value: unknown): value is SfByteSequence => {
	return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'bytes';
};

export const isSfToken = (value: unknown): value is SfToken => {
	return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'token';
};

export const isSfInnerList = (member: SfMember): member is SfInnerList => {
	return Array.isArray(member[0]);
};

// #region parser

const isLowerAlpha = (c: number): boolean => c >= 0x61 && c <= 0x7a;
const isAlpha = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;

const isKeyChar = (c: number): boolean => {
	return isLowerAlpha(c) || isDigit(c) || c === 0x5f || c === 0x2d || c === 0x2e || c === 0x2a;
};

const isTchar = (c: number): boolean => {
	return (
		isAlpha(c) ||
		isDigit(c) ||
		c === 0x21 || // !
		c === 0x23 || // #
		c === 0x24 || // $
		c === 0x25 || // %
		c === 0x26 || // &
		c === 0x27 || // '
		c === 0x2a || // *
		c === 0x2b || // +
		c === 0x2d || // -
		c === 0x2e || // .
		c === 0x5e || // ^
		c === 0x5f || // _
		c === 0x60 || // `
		c === 0x7c || // |
		c === 0x7e // ~
	);
};

const isTokenChar = (c: number): boolean => isTchar(c) || c === 0x3a || c === 0x2f;

const isBase64Char = (c: number): boolean => {
	return isAlpha(c) || isDigit(c) || c === 0x2b || c === 0x2f || c === 0x3d;
};

class Parser {
	readonly input: string;
	pos: number;

	constructor(input: string) {
		this.input = input;
		this.pos = 0;
	}

	skipSp(): void {
		while (this.pos < this.input.length && this.input.charCodeAt(this.pos) === 0x20) {
			this.pos++;
		}
	}

	skipOws(): void {
		while (this.pos < this.input.length) {
			const c = this.input.charCodeAt(this.pos);
			if (c === 0x20 || c === 0x09) {
				this.pos++;
			} else {
				break;
			}
		}
	}

	parseKey(): string {
		const start = this.pos;
		if (start >= this.input.length) {
			throw new SyntaxError(`expected key at position ${start}`);
		}
		const first = this.input.charCodeAt(start);
		if (!isLowerAlpha(first) && first !== 0x2a) {
			throw new SyntaxError(`invalid key start at position ${start}`);
		}
		this.pos++;
		while (this.pos < this.input.length && isKeyChar(this.input.charCodeAt(this.pos))) {
			this.pos++;
		}
		return this.input.slice(start, this.pos);
	}

	parseString(): string {
		// consume opening '"'
		this.pos++;
		let out = '';
		while (this.pos < this.input.length) {
			const c = this.input.charCodeAt(this.pos++);
			if (c === 0x5c) {
				if (this.pos >= this.input.length) {
					throw new SyntaxError(`unterminated escape in string`);
				}
				const next = this.input.charCodeAt(this.pos++);
				if (next !== 0x22 && next !== 0x5c) {
					throw new SyntaxError(`invalid escape sequence in string`);
				}
				out += String.fromCharCode(next);
			} else if (c === 0x22) {
				return out;
			} else if (c < 0x20 || c > 0x7e) {
				throw new SyntaxError(`invalid character in string`);
			} else {
				out += String.fromCharCode(c);
			}
		}
		throw new SyntaxError(`unterminated string`);
	}

	parseByteSequence(): SfByteSequence {
		// consume opening ':'
		this.pos++;
		const start = this.pos;
		while (this.pos < this.input.length) {
			const c = this.input.charCodeAt(this.pos);
			if (c === 0x3a) {
				const b64 = this.input.slice(start, this.pos);
				this.pos++;
				if (b64.length === 0) {
					return { type: 'bytes', value: new Uint8Array(0) };
				}
				const decoded = b64.charCodeAt(b64.length - 1) === 0x3d ? fromBase64Pad(b64) : fromBase64(b64);
				return { type: 'bytes', value: decoded };
			}
			if (!isBase64Char(c)) {
				throw new SyntaxError(`invalid base64 character in byte sequence`);
			}
			this.pos++;
		}
		throw new SyntaxError(`unterminated byte sequence`);
	}

	parseBoolean(): boolean {
		// consume '?'
		this.pos++;
		if (this.pos >= this.input.length) {
			throw new SyntaxError(`unterminated boolean`);
		}
		const c = this.input.charCodeAt(this.pos++);
		if (c === 0x31) {
			return true;
		}
		if (c === 0x30) {
			return false;
		}
		throw new SyntaxError(`invalid boolean value`);
	}

	parseNumber(): number {
		const start = this.pos;
		let isDecimal = false;
		if (this.input.charCodeAt(this.pos) === 0x2d) {
			this.pos++;
		}
		const digitsStart = this.pos;
		while (this.pos < this.input.length && isDigit(this.input.charCodeAt(this.pos))) {
			this.pos++;
		}
		const intLen = this.pos - digitsStart;
		if (intLen === 0 || intLen > 15) {
			throw new SyntaxError(`invalid number at position ${start}`);
		}
		if (this.pos < this.input.length && this.input.charCodeAt(this.pos) === 0x2e) {
			isDecimal = true;
			if (intLen > 12) {
				throw new SyntaxError(`decimal integer part too long`);
			}
			this.pos++;
			const fracStart = this.pos;
			while (this.pos < this.input.length && isDigit(this.input.charCodeAt(this.pos))) {
				this.pos++;
			}
			const fracLen = this.pos - fracStart;
			if (fracLen === 0 || fracLen > 3) {
				throw new SyntaxError(`invalid decimal fraction at position ${start}`);
			}
		}
		const raw = this.input.slice(start, this.pos);
		const num = Number(raw);
		if (!Number.isFinite(num) || (!isDecimal && !Number.isSafeInteger(num))) {
			throw new SyntaxError(`number out of range: ${raw}`);
		}
		return num;
	}

	parseToken(): SfToken {
		const start = this.pos;
		const first = this.input.charCodeAt(start);
		if (!isAlpha(first) && first !== 0x2a) {
			throw new SyntaxError(`invalid token start at position ${start}`);
		}
		this.pos++;
		while (this.pos < this.input.length && isTokenChar(this.input.charCodeAt(this.pos))) {
			this.pos++;
		}
		return { type: 'token', value: this.input.slice(start, this.pos) };
	}

	parseBareItem(): SfBareItem {
		if (this.pos >= this.input.length) {
			throw new SyntaxError(`unexpected end of input`);
		}
		const c = this.input.charCodeAt(this.pos);
		if (c === 0x22) {
			return this.parseString();
		}
		if (c === 0x3a) {
			return this.parseByteSequence();
		}
		if (c === 0x3f) {
			return this.parseBoolean();
		}
		if (c === 0x2d || isDigit(c)) {
			return this.parseNumber();
		}
		if (isAlpha(c) || c === 0x2a) {
			return this.parseToken();
		}
		throw new SyntaxError(`unexpected character at position ${this.pos}`);
	}

	parseParameters(): SfParameters {
		const params: SfParameters = new Map();
		while (this.pos < this.input.length && this.input.charCodeAt(this.pos) === 0x3b) {
			this.pos++;
			this.skipSp();
			const key = this.parseKey();
			let value: SfBareItem = true;
			if (this.pos < this.input.length && this.input.charCodeAt(this.pos) === 0x3d) {
				this.pos++;
				value = this.parseBareItem();
			}
			// RFC 9651 §4.2.3.2: overwrite any existing key (keeping latest position)
			if (params.has(key)) {
				params.delete(key);
			}
			params.set(key, value);
		}
		return params;
	}

	parseItem(): SfItem {
		const bare = this.parseBareItem();
		const params = this.parseParameters();
		return [bare, params];
	}

	parseInnerList(): SfInnerList {
		// consume '('
		this.pos++;
		const items: SfItem[] = [];
		while (this.pos < this.input.length) {
			this.skipSp();
			if (this.pos < this.input.length && this.input.charCodeAt(this.pos) === 0x29) {
				this.pos++;
				const params = this.parseParameters();
				return [items, params];
			}
			items.push(this.parseItem());
			if (this.pos >= this.input.length) {
				throw new SyntaxError(`unterminated inner list`);
			}
			const next = this.input.charCodeAt(this.pos);
			if (next !== 0x20 && next !== 0x29) {
				throw new SyntaxError(`expected space or ')' in inner list at position ${this.pos}`);
			}
		}
		throw new SyntaxError(`unterminated inner list`);
	}

	parseDictionary(): SfDictionary {
		const dict: SfDictionary = new Map();
		this.skipSp();
		if (this.pos >= this.input.length) {
			return dict;
		}
		while (this.pos < this.input.length) {
			const key = this.parseKey();
			let member: SfMember;
			if (this.pos < this.input.length && this.input.charCodeAt(this.pos) === 0x3d) {
				this.pos++;
				if (this.pos < this.input.length && this.input.charCodeAt(this.pos) === 0x28) {
					member = this.parseInnerList();
				} else {
					member = this.parseItem();
				}
			} else {
				const params = this.parseParameters();
				member = [true, params];
			}
			if (dict.has(key)) {
				dict.delete(key);
			}
			dict.set(key, member);

			this.skipOws();
			if (this.pos >= this.input.length) {
				break;
			}
			if (this.input.charCodeAt(this.pos) !== 0x2c) {
				throw new SyntaxError(`expected ',' in dictionary at position ${this.pos}`);
			}
			this.pos++;
			this.skipOws();
			if (this.pos >= this.input.length) {
				throw new SyntaxError(`trailing ',' in dictionary`);
			}
		}
		return dict;
	}
}

export const parseDictionary = (input: string): SfDictionary => {
	const parser = new Parser(input);
	const dict = parser.parseDictionary();
	parser.skipSp();
	if (parser.pos !== input.length) {
		throw new SyntaxError(`unexpected trailing input at position ${parser.pos}`);
	}
	return dict;
};

// #endregion

// #region serializer

const serializeString = (str: string): string => {
	let out = '"';
	for (let i = 0; i < str.length; i++) {
		const c = str.charCodeAt(i);
		if (c < 0x20 || c > 0x7e) {
			throw new TypeError(`invalid character in structured field string`);
		}
		if (c === 0x22 || c === 0x5c) {
			out += '\\';
		}
		out += str[i];
	}
	return `${out}"`;
};

const serializeBareItem = (value: SfBareItem): string => {
	if (typeof value === 'string') {
		return serializeString(value);
	}
	if (typeof value === 'number') {
		return String(value);
	}
	if (typeof value === 'boolean') {
		return value ? '?1' : '?0';
	}
	if (value.type === 'token') {
		return value.value;
	}
	return `:${toBase64Pad(value.value)}:`;
};

const serializeParameters = (params: SfParameters): string => {
	let out = '';
	for (const [key, value] of params) {
		if (value === true) {
			out += `;${key}`;
		} else {
			out += `;${key}=${serializeBareItem(value)}`;
		}
	}
	return out;
};

export const serializeItem = (item: SfItem): string => {
	return `${serializeBareItem(item[0])}${serializeParameters(item[1])}`;
};

export const serializeInnerList = (list: SfInnerList): string => {
	const items = list[0].map(serializeItem).join(' ');
	return `(${items})${serializeParameters(list[1])}`;
};

export const serializeDictionary = (dict: SfDictionary): string => {
	const parts: string[] = [];
	for (const [key, member] of dict) {
		if (isSfInnerList(member)) {
			parts.push(`${key}=${serializeInnerList(member)}`);
		} else if (member[0] === true) {
			parts.push(`${key}${serializeParameters(member[1])}`);
		} else {
			parts.push(`${key}=${serializeItem(member)}`);
		}
	}
	return parts.join(', ');
};

// #endregion
