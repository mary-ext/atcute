import { defs as identityDefs } from '@atcute/identity';
import {
	type Handle,
	type Nsid,
	type RecordKey,
	type Tid,
	isHandle,
	isNsid,
	isRecordKey,
	isTid,
} from '@atcute/lexicons/syntax';
import { ValidationError, parse } from '@atcute/lexicons/validations';

import * as v from 'valibot';

import type { Collections } from './collections.ts';
import type { SkippedEvent, TapEvent } from './events.ts';

/** Tap sends an empty string if it hasn't resolved the handle yet */
export const optionalHandle = v.pipe(
	v.string(),
	v.transform((handle): Handle | undefined => (isHandle(handle) ? handle : undefined)),
);

export const integer = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const recordEntries = {
	did: identityDefs.didString,
	rev: v.custom<Tid>(isTid, `must be a tid`),
	collection: v.custom<Nsid>(isNsid, `must be an nsid`),
	rkey: v.custom<RecordKey>(isRecordKey, `must be a record key`),
	live: v.boolean(),
};

const putEntries = {
	...recordEntries,
	cid: v.string(),
	// missing if Tap failed to decode it
	record: v.record(v.string(), v.unknown()),
};

const eventSchema = v.variant('type', [
	v.object({
		id: integer,
		type: v.literal('record'),
		record: v.variant('action', [
			v.object({ ...putEntries, action: v.literal('create') }),
			v.object({ ...putEntries, action: v.literal('update') }),
			v.object({ ...recordEntries, action: v.literal('delete') }),
		]),
	}),
	v.object({
		id: integer,
		type: v.literal('identity'),
		identity: v.object({
			did: identityDefs.didString,
			handle: optionalHandle,
			is_active: v.boolean(),
			status: v.string(),
		}),
	}),
]);

const idSchema = v.object({ id: integer });

/** outcome of reading a message, `id` is missing if it's too malformed to be acknowledged */
export type ReadResult =
	| { ok: true; event: TapEvent }
	| { ok: false; id: number | undefined; skipped: SkippedEvent };

/**
 * reads an event sent by Tap
 *
 * @param message JSON message
 * @param collections collections to accept
 * @returns the event, or why it should be skipped
 */
export const readMessage = (message: string, collections: Collections): ReadResult => {
	let json: unknown;
	try {
		json = JSON.parse(message);
	} catch (cause) {
		const error = new Error(`failed to parse message`, { cause });
		return { ok: false, id: undefined, skipped: { reason: 'invalid-message', message, error } };
	}

	const result = v.safeParse(eventSchema, json);
	if (!result.success) {
		const error = new Error(`invalid event: ${v.summarize(result.issues)}`);
		return { ok: false, id: getId(json), skipped: { reason: 'invalid-message', message, error } };
	}

	const event = toEvent(result.output);
	if (event.kind !== 'record') {
		return { ok: true, event };
	}

	if (!collections.has(event.collection)) {
		return { ok: false, id: event.id, skipped: { reason: 'unlisted-collection', event } };
	}

	const schema = collections.schemas.get(event.collection);
	if (event.operation === 'delete' || schema === undefined) {
		return { ok: true, event };
	}

	try {
		return { ok: true, event: { ...event, record: parse(schema, event.record) } };
	} catch (error) {
		if (!(error instanceof ValidationError)) {
			throw error;
		}

		return { ok: false, id: event.id, skipped: { reason: 'invalid-record', event, error } };
	}
};

const toEvent = (message: v.InferOutput<typeof eventSchema>): TapEvent => {
	const { id } = message;

	if (message.type === 'identity') {
		const { did, handle, is_active: active, status } = message.identity;

		return { kind: 'identity', id, did, ...(handle !== undefined && { handle }), active, status };
	}

	const { did, collection, rkey, rev, live } = message.record;
	const base = { id, did, collection, rkey, uri: `at://${did}/${collection}/${rkey}`, rev, live } as const;

	if (message.record.action === 'delete') {
		return { kind: 'record', operation: 'delete', ...base };
	}

	const { action: operation, cid, record } = message.record;

	return { kind: 'record', operation, ...base, cid, record };
};

const getId = (json: unknown): number | undefined => {
	return v.is(idSchema, json) ? json.id : undefined;
};
