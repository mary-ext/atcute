import { describe, expect, it } from 'vitest';

import { identityMessage, post } from './_test-util/messages.ts';
import { type CollectionFilter, parseCollections } from './collections.ts';
import { readMessage } from './messages.ts';

const base = {
	did: 'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
	rev: '3k3m5z2zq2f2x',
	collection: 'com.example.post',
	rkey: '3k3m5z2zq2f2z',
	live: true,
};
const uri = `at://${base.did}/${base.collection}/${base.rkey}`;
const cid = 'bafyreidwaivazkwu67xztlmuobx35hs2lnfh3kolmgfmucldvhd3sgzcqi';
const value = { $type: 'com.example.post', text: 'hello' };

const read = (json: unknown, filters?: CollectionFilter[]) => {
	return readMessage(typeof json === 'string' ? json : JSON.stringify(json), parseCollections(filters));
};

const recordMessage = (overrides: Record<string, unknown>) => {
	return { id: 1, type: 'record', record: { ...base, action: 'create', cid, record: value, ...overrides } };
};

describe('events', () => {
	it.each(['create', 'update'])('reads a %s', (operation) => {
		expect(read(recordMessage({ action: operation }))).toEqual({
			ok: true,
			event: { kind: 'record', operation, id: 1, ...base, uri, cid, record: value },
		});
	});

	it('reads a delete', () => {
		expect(read({ id: 1, type: 'record', record: { ...base, action: 'delete' } })).toEqual({
			ok: true,
			event: { kind: 'record', operation: 'delete', id: 1, ...base, uri },
		});
	});

	it('reads an identity event', () => {
		expect(read(identityMessage(1, { is_active: false, status: 'suspended' }))).toEqual({
			ok: true,
			event: {
				kind: 'identity',
				id: 1,
				did: 'did:web:alice.test',
				handle: 'alice.test',
				active: false,
				status: 'suspended',
			},
		});
	});

	it('leaves out handles that are not resolved yet', () => {
		const result = read(identityMessage(1, { handle: '' }));
		expect(result).toMatchObject({ ok: true });
		expect(result).not.toHaveProperty('event.handle');
	});
});

describe('invalid messages', () => {
	it.each([
		['an unknown type', { id: 7, type: 'label', label: {} }],
		['an unknown operation', { ...recordMessage({ action: 'rename' }), id: 7 }],
		['an invalid did', identityMessage(7, { did: 'alice' })],
		// tap failed to decode it
		['a missing record', { ...recordMessage({ record: undefined }), id: 7 }],
	])('can be acknowledged with %s', (_name, message) => {
		expect(read(message)).toEqual({
			ok: false,
			id: 7,
			skipped: { reason: 'invalid-message', message: JSON.stringify(message), error: expect.any(Error) },
		});
	});

	it.each(['not json', 'null', '[]', '{"id":"7"}', '{"id":-1}'])('has no ID for %s', (message) => {
		expect(read(message)).toMatchObject({ ok: false, id: undefined, skipped: { message } });
	});
});

describe('collections', () => {
	it.each([[['com.example.post']], [['com.example.*']], [[post]], [[{ mainSchema: post }]]])(
		'accepts records matching %j',
		(filters) => {
			expect(read(recordMessage({}), filters)).toMatchObject({ ok: true });
		},
	);

	it('skips records of other collections, but not identity events', () => {
		const filters = ['com.example.like', 'com.exam.*'];

		expect(read(recordMessage({}), filters)).toMatchObject({
			ok: false,
			id: 1,
			skipped: { reason: 'unlisted-collection', event: { uri } },
		});
		expect(read(identityMessage(1), filters)).toMatchObject({ ok: true });
	});

	it('skips records that do not match their schema', () => {
		expect(read(recordMessage({ record: { ...value, text: 1 } }), [post])).toMatchObject({
			ok: false,
			id: 1,
			skipped: { reason: 'invalid-record', event: { uri }, error: { name: 'ValidationError' } },
		});
	});

	it('does not validate deleted records', () => {
		const message = { id: 1, type: 'record', record: { ...base, action: 'delete' } };
		expect(read(message, [post])).toMatchObject({ ok: true });
	});

	it('rejects invalid filters', () => {
		expect(() => parseCollections([])).toThrow(RangeError);
		expect(() => parseCollections(['post'])).toThrow(TypeError);
	});
});
