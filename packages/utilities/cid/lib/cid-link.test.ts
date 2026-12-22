import { describe, expect, it } from 'vitest';

import { fromCidLink, isCidLink, toCidLink, toLinkBytes } from './cid-link.ts';
import { fromString } from './codec.ts';

const STRING = 'bafyreihffx5a2e7k5uwrmmgofbvzujc5cmw5h4espouwuxt3liqoflx3ee';
const CID = fromString(STRING);

describe.each([
	['wrapped', toCidLink(CID)],
	['plain', { $link: STRING }],
])('%s links', (_name, link) => {
	it('convert back to CIDs, bytes, and JSON', () => {
		expect(isCidLink(link)).toBe(true);
		expect(link.$link).toBe(STRING);
		expect(fromCidLink(link)).toEqual(CID);
		expect(toLinkBytes(link)).toEqual(CID.bytes);
		expect(JSON.stringify(link)).toBe(`{"$link":"${STRING}"}`);
	});
});

it.each([null, undefined, STRING, {}, { $link: 1 }])('isCidLink rejects %j', (value) => {
	expect(isCidLink(value)).toBe(false);
});

it('rejects links to malformed CIDs', () => {
	expect(() => toLinkBytes({ $link: 'bafyreaa' })).toThrow(/not a valid cid string/);
	expect(() => fromCidLink({ $link: 'bafyreaa' })).toThrow(/not a valid cid string/);
});
