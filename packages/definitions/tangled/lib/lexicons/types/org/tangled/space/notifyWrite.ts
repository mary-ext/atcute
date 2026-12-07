import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.procedure('org.tangled.space.notifyWrite', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * CAR bytes holding the commit and added blocks. If the notice has no blocks, recover the commit via
			 * `org.tangled.space.listRepoOps`.
			 */
			blocks: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.bytes()),
			get ops() {
				return /*#__PURE__*/ v.array(opSchema);
			},
			/** Previous revision, omitted on the repo's first commit. */
			prevRev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
			/** Repo revision after this commit. */
			rev: /*#__PURE__*/ v.tidString(),
			/** Private repo DID. */
			space: /*#__PURE__*/ v.didString(),
		}),
	},
	output: null,
});
const _opSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.space.notifyWrite#op')),
	action: /*#__PURE__*/ v.string<'create' | 'delete' | 'update' | (string & {})>(),
	cid: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.cidString()),
	collection: /*#__PURE__*/ v.nsidString(),
	prev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.cidString()),
	rkey: /*#__PURE__*/ v.recordKeyString(),
	/**
	 * Optional record value for creates and updates. If the notice doesn't have enough data to apply the op,
	 * recover it via `org.tangled.space.listRepoOps`.
	 */
	value: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.unknown()),
});

type main$schematype = typeof _mainSchema;
type op$schematype = typeof _opSchema;

export interface mainSchema extends main$schematype {}
export interface opSchema extends op$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const opSchema = _opSchema as opSchema;

export interface Op extends v.InferInput<typeof opSchema> {}

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'org.tangled.space.notifyWrite': mainSchema;
	}
}
