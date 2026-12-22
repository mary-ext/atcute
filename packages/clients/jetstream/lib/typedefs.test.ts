import { parse } from 'valibot';
import { describe, expect, it } from 'vitest';

import { jetstreamEventSchema } from './typedefs.ts';

const did = 'did:plc:eygmaihciaxprqvxpfvl6flk';
const upstream = { did, seq: 1, time: '2024-09-09T19:46:02.329308Z' };

describe('jetstreamEventSchema', () => {
	it.each([
		['without the v2 sequence cursor', { kind: 'account', account: { ...upstream, active: true } }],
		['with the v2 sequence cursor', { kind: 'account', cursor: 1, account: { ...upstream, active: true } }],
		['for an identity without a handle', { kind: 'identity', identity: upstream }],
	])('accepts events %s', (_name, fields) => {
		const event = { did, time_us: 1_725_911_162_329_308, ...fields };

		expect(parse(jetstreamEventSchema, event)).toEqual(event);
	});
});
