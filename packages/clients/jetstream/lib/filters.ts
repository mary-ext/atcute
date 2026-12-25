import { type Did, isDid, isNsid } from '@atcute/lexicons/syntax';
import type {
	InferOutput,
	LiteralSchema,
	ObjectSchema,
	OptionalSchema,
	RecordKeySchema,
	RecordSchema,
} from '@atcute/lexicons/validations';
import type { Namespaced } from '@atcute/subscription-client';

import type { AccountEvent, CommitEvent, EventKind, IdentityEvent, SyncEvent } from './events.ts';

/** limits from the lexicon */
const MAX_COLLECTIONS = 100;
const MAX_DIDS = 10_000;

/** any record schema */
export type AnyRecordSchema = RecordSchema<ObjectSchema, RecordKeySchema>;

/** NSID, `<prefix>.*` pattern, or a record schema to validate with */
export type CollectionFilter = string | AnyRecordSchema | Namespaced<AnyRecordSchema>;

type SchemaOf<TFilter> = TFilter extends Namespaced<infer TSchema> ? TSchema : TFilter;
type RecordTypeOf<TRecord> = TRecord extends { $type: infer TType extends string } ? TType : never;

type CommitFor<TFilter> = TFilter extends string
	? TFilter extends `${infer TPrefix}.*`
		? CommitEvent<`${TPrefix}.${string}`>
		: string extends TFilter
			? CommitEvent
			: CommitEvent<TFilter>
	: SchemaOf<TFilter> extends infer TSchema extends AnyRecordSchema
		? CommitEvent<RecordTypeOf<InferOutput<TSchema>>, InferOutput<TSchema>>
		: never;

/** extracts the event type from filters */
export type EventFor<TFilter extends CollectionFilter, TKind extends EventKind> = {
	account: AccountEvent;
	commit: CommitFor<TFilter>;
	identity: IdentityEvent;
	sync: SyncEvent;
}[TKind];

/** parsed collection filters */
export interface Collections {
	/** NSIDs and patterns, `undefined` for all collections */
	wire: string[] | undefined;
	/** schemas by NSID */
	schemas: Map<string, AnyRecordSchema>;
	/**
	 * checks if a collection matches
	 *
	 * @param collection collection NSID
	 * @returns true if it matches
	 */
	has(collection: string): boolean;
}

/**
 * parses collection filters
 *
 * @param filters collection filters
 * @returns parsed filters
 * @throws {RangeError} if there are none or too many
 * @throws {TypeError} if one is invalid
 */
export const parseCollections = (filters: readonly CollectionFilter[] | undefined): Collections => {
	const exact = new Set<string>();
	const patterns = new Set<string>();
	const schemas = new Map<string, AnyRecordSchema>();

	if (filters === undefined) {
		return { wire: undefined, schemas, has: () => true };
	}

	for (const filter of filters) {
		if (typeof filter !== 'string') {
			const schema = 'mainSchema' in filter ? filter.mainSchema : filter;
			const type = getRecordType(schema);

			exact.add(type);
			schemas.set(type, schema);
		} else if (filter.length > 2 && filter.endsWith('.*')) {
			patterns.add(filter);
		} else if (isNsid(filter)) {
			exact.add(filter);
		} else {
			throw new TypeError(`invalid collection filter: ${filter}`);
		}
	}

	const wire = [...exact, ...patterns];
	const prefixes = Array.from(patterns, (pattern) => pattern.slice(0, -1));

	if (wire.length === 0) {
		throw new RangeError(`expected at least one collection, omit the option to receive all of them`);
	}
	if (wire.length > MAX_COLLECTIONS) {
		throw new RangeError(`expected at most ${MAX_COLLECTIONS} collections; actual=${wire.length}`);
	}

	return {
		wire,
		schemas,
		has(collection) {
			return exact.has(collection) || prefixes.some((prefix) => collection.startsWith(prefix));
		},
	};
};

/**
 * parses DID filters
 *
 * @param dids DID filters
 * @returns set of DIDs, `undefined` for all of them
 * @throws {RangeError} if there are too many
 * @throws {TypeError} if one is invalid
 */
export const parseDids = (dids: readonly Did[] | undefined): Set<Did> | undefined => {
	if (dids === undefined) {
		return;
	}

	const set = new Set(dids);

	for (const did of set) {
		if (!isDid(did)) {
			throw new TypeError(`invalid did: ${String(did)}`);
		}
	}
	if (set.size > MAX_DIDS) {
		throw new RangeError(`expected at most ${MAX_DIDS} dids; actual=${set.size}`);
	}

	return set;
};

const getRecordType = (schema: AnyRecordSchema): string => {
	const $type: LiteralSchema<string> | OptionalSchema<LiteralSchema<string>> = schema.object.shape.$type;

	return $type.type === 'optional' ? $type.wrapped.expected : $type.expected;
};
