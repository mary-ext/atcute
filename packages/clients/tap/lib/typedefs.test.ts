import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { flattenTapEvent, tapEventWireSchema } from './typedefs.ts';

const base = {
	did: 'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
	rev: '3k3m5z2zq2f2x',
	collection: 'app.bsky.feed.post',
	rkey: '3k3m5z2zq2f2x',
	live: true,
};
const cid = 'bafyreigkq6j3o7v2xq2xq2xq2xq2xq2xq2xq2xq2xq2xq2xq2xq2x';

describe('tap events', () => {
	it.each([
		['a create', { ...base, action: 'create', cid, record: { text: 'hello' } }],
		['an update', { ...base, action: 'update', cid, record: { text: 'hello' } }],
		// tap sends these when it fails to decode the record
		['a create without its record', { ...base, action: 'create', cid }],
		['a delete', { ...base, action: 'delete' }],
	])('flattens %s', (_name, record) => {
		const wire = v.parse(tapEventWireSchema, { id: 1, type: 'record', record });

		expect(flattenTapEvent(wire)).toEqual({ id: 1, type: 'record', ...record });
	});

	it('flattens an identity event', () => {
		const identity = { did: base.did, handle: 'alice.test', is_active: false, status: 'suspended' };
		const wire = v.parse(tapEventWireSchema, { id: 1, type: 'identity', identity });

		expect(flattenTapEvent(wire)).toEqual({
			id: 1,
			type: 'identity',
			did: base.did,
			handle: 'alice.test',
			isActive: false,
			status: 'suspended',
		});
	});

	it.each(['create', 'update'])('rejects a %s without its cid', (action) => {
		const event = { id: 1, type: 'record', record: { ...base, action } };

		expect(v.is(tapEventWireSchema, event)).toBe(false);
	});
});
