import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _leaseSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.space.refreshLease#lease')),
	/** When this lease expires unless refreshed. */
	expiresAt: /*#__PURE__*/ v.datetimeString(),
	indexer: /*#__PURE__*/ v.didString(),
	/**
	 * Whole seconds left on the lease when the knot prepares the response, rounded down.
	 *
	 * @minimum 0
	 */
	leaseSeconds: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.integer()),
});
const _mainSchema = /*#__PURE__*/ v.procedure('org.tangled.space.refreshLease', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** Allowed indexer DID to refresh. Refreshes all allowed, unblocked indexers when omitted. */
			indexer: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.didString()),
			/** Private repo DID. */
			repo: /*#__PURE__*/ v.didString(),
		}),
	},
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get leases() {
				return /*#__PURE__*/ v.array(leaseSchema);
			},
		}),
	},
});

type lease$schematype = typeof _leaseSchema;
type main$schematype = typeof _mainSchema;

export interface leaseSchema extends lease$schematype {}
export interface mainSchema extends main$schematype {}

export const leaseSchema = _leaseSchema as leaseSchema;
export const mainSchema = _mainSchema as mainSchema;

export interface Lease extends v.InferInput<typeof leaseSchema> {}

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'org.tangled.space.refreshLease': mainSchema;
	}
}
