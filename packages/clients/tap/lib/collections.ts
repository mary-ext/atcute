import { isNsid } from '@atcute/lexicons/syntax';
import type {
	InferOutput,
	LiteralSchema,
	ObjectSchema,
	OptionalSchema,
	RecordKeySchema,
	RecordSchema,
} from '@atcute/lexicons/validations';

import type { IdentityEvent, RecordEvent } from './events.ts';

/** generated lexicon module */
export type Namespaced<T> = { mainSchema: T };

/** any record schema */
export type AnyRecordSchema = RecordSchema<ObjectSchema, RecordKeySchema>;

/** NSID, `<prefix>.*` pattern, or a record schema to validate with */
export type CollectionFilter = string | AnyRecordSchema | Namespaced<AnyRecordSchema>;

type SchemaOf<TFilter> = TFilter extends Namespaced<infer TSchema> ? TSchema : TFilter;
type RecordTypeOf<TRecord> = TRecord extends { $type: infer TType extends string } ? TType : never;

type RecordEventFor<TFilter> = TFilter extends string
	? TFilter extends `${infer TPrefix}.*`
		? RecordEvent<`${TPrefix}.${string}`>
		: string extends TFilter
			? RecordEvent
			: RecordEvent<TFilter>
	: SchemaOf<TFilter> extends infer TSchema extends AnyRecordSchema
		? RecordEvent<RecordTypeOf<InferOutput<TSchema>>, InferOutput<TSchema>>
		: never;

/** extracts the event type from collection filters */
export type EventFor<TFilter extends CollectionFilter> = IdentityEvent | RecordEventFor<TFilter>;

/** parsed collection filters */
export interface Collections {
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
 * @throws {RangeError} if there are none
 * @throws {TypeError} if one is invalid
 */
export const parseCollections = (filters: readonly CollectionFilter[] | undefined): Collections => {
	const exact = new Set<string>();
	const prefixes: string[] = [];
	const schemas = new Map<string, AnyRecordSchema>();

	if (filters === undefined) {
		return { schemas, has: () => true };
	}
	if (filters.length === 0) {
		throw new RangeError(`expected at least one collection, omit the option to receive all of them`);
	}

	for (const filter of filters) {
		if (typeof filter !== 'string') {
			const schema = 'mainSchema' in filter ? filter.mainSchema : filter;
			const type = getRecordType(schema);

			exact.add(type);
			schemas.set(type, schema);
		} else if (filter.length > 2 && filter.endsWith('.*')) {
			prefixes.push(filter.slice(0, -1));
		} else if (isNsid(filter)) {
			exact.add(filter);
		} else {
			throw new TypeError(`invalid collection filter: ${filter}`);
		}
	}

	return {
		schemas,
		has(collection) {
			return exact.has(collection) || prefixes.some((prefix) => collection.startsWith(prefix));
		},
	};
};

const getRecordType = (schema: AnyRecordSchema): string => {
	const $type: LiteralSchema<string> | OptionalSchema<LiteralSchema<string>> = schema.object.shape.$type;

	return $type.type === 'optional' ? $type.wrapped.expected : $type.expected;
};
