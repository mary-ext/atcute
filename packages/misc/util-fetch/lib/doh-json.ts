import * as v from 'valibot';

import { pipe } from './pipeline.ts';
import { isResponseOk, parseResponseAsJson, validateJsonWith } from './transformers.ts';

const uint32 = v.pipe(
	v.number(),
	v.check((input) => Number.isInteger(input) && input >= 0 && input <= 2 ** 32 - 1),
);

const question = v.looseObject({
	name: v.string(),
	type: v.literal(16), // TXT
});

const isAsciiDigit = (code: number): boolean => {
	return code >= 0x30 && code <= 0x39;
};

const isAsciiWhitespace = (code: number): boolean => {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
};

const unquoteTxtData = (input: string): string => {
	const len = input.length;
	if (len === 0 || input.charCodeAt(0) !== 0x22 /* " */) {
		return input;
	}

	let out = '';
	let idx = 0;

	while (idx < len) {
		if (input.charCodeAt(idx) !== 0x22 /* " */) {
			return input;
		}
		idx++;

		let start = idx;
		let closed = false;

		while (idx < len) {
			const code = input.charCodeAt(idx);
			if (code === 0x22 /* " */) {
				out += input.slice(start, idx);
				idx++;
				closed = true;
				break;
			}

			if (code !== 0x5c /* \ */) {
				idx++;
				continue;
			}

			out += input.slice(start, idx);
			idx++;
			if (idx >= len) {
				return input;
			}

			// RFC 1035 §5.1 decimal escape (\DDD)
			if (
				idx + 2 < len &&
				isAsciiDigit(input.charCodeAt(idx)) &&
				isAsciiDigit(input.charCodeAt(idx + 1)) &&
				isAsciiDigit(input.charCodeAt(idx + 2))
			) {
				const value =
					(input.charCodeAt(idx) - 0x30) * 100 +
					(input.charCodeAt(idx + 1) - 0x30) * 10 +
					(input.charCodeAt(idx + 2) - 0x30);
				if (value > 255) {
					return input;
				}
				out += String.fromCharCode(value);
				idx += 3;
			} else {
				out += input[idx]!;
				idx++;
			}

			start = idx;
		}

		if (!closed) {
			return input;
		}

		while (idx < len && isAsciiWhitespace(input.charCodeAt(idx))) {
			idx++;
		}
	}

	return out;
};

const record = v.looseObject({
	name: v.string(),
	type: uint32,
	TTL: uint32,
	data: v.string(),
});

/** DoH JSON response schema for TXT record queries */
export const dohJsonTxtResult = v.looseObject({
	/** DNS response code */
	Status: uint32,
	/** whether response is truncated */
	TC: v.boolean(),
	/** whether recursive desired bit is set, always true for Google and Cloudflare DoH */
	RD: v.boolean(),
	/** whether recursive available bit is set, always true for Google and Cloudflare DoH */
	RA: v.boolean(),
	/** whether response data was validated with DNSSEC */
	AD: v.boolean(),
	/** whether client asked to disable DNSSEC validation */
	CD: v.boolean(),
	/** requested records */
	Question: v.tuple([question]),
	/** answers */
	Answer: v.optional(
		v.pipe(
			v.array(record),
			v.transform((answers) => {
				const result = [];
				for (let idx = 0, len = answers.length; idx < len; idx++) {
					const entry = answers[idx]!;
					if (entry.type === 16 /* TXT */) {
						result.push({ ...entry, data: unquoteTxtData(entry.data) });
					}
				}
				return result;
			}),
		),
		() => [],
	),
	/** authority */
	Authority: v.optional(v.array(record)),
	/** comment from the DNS server */
	Comment: v.optional(v.union([v.string(), v.array(v.string())])),
});

export type DohJsonTxtResult = v.InferOutput<typeof dohJsonTxtResult>;

/** fetch handler pipeline for DoH JSON TXT record responses */
export const fetchDohJsonTxt = pipe(
	isResponseOk,
	parseResponseAsJson(/^application\/(dns-)?json$/, 16 * 1024),
	validateJsonWith(dohJsonTxtResult),
);
