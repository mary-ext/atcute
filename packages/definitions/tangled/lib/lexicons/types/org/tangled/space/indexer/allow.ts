import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.record(
	/*#__PURE__*/ v.string(),
	/*#__PURE__*/ v.object({
		$type: /*#__PURE__*/ v.literal('org.tangled.space.indexer.allow'),
		createdAt: /*#__PURE__*/ v.datetimeString(),
		/**
		 * Read methods the indexer may call on this repo. The knot's configured methods for the indexer are
		 * always included.
		 *
		 * @minLength 1
		 */
		lxm: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.nsidString()), [
			/*#__PURE__*/ v.arrayLength(1),
		]),
		/**
		 * Seconds a lease lasts after a refresh. The knot rejects values outside its range, 1 to 30 days by
		 * default. Absent means the knot's default.
		 *
		 * @minimum 1
		 */
		ttl: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1)]),
		),
	}),
);

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}

declare module '@atcute/lexicons/ambient' {
	interface Records {
		'org.tangled.space.indexer.allow': mainSchema;
	}
}
