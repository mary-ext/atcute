import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _leaseSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.knot.notifyLeaseGranted#lease')),
	/** When the recipient's lease expires unless refreshed. */
	expiresAt: /*#__PURE__*/ v.datetimeString(),
	space: /*#__PURE__*/ v.didString(),
});
const _mainSchema = /*#__PURE__*/ v.procedure('org.tangled.knot.notifyLeaseGranted', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** @maxLength 1000 */
			get leases() {
				return /*#__PURE__*/ v.optional(
					/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(leaseSchema), [
						/*#__PURE__*/ v.arrayLength(0, 1000),
					]),
				);
			},
			/**
			 * Private repo DIDs.
			 *
			 * @maxLength 1000
			 */
			spaces: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString()), [
				/*#__PURE__*/ v.arrayLength(0, 1000),
			]),
		}),
	},
	output: null,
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

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'org.tangled.knot.notifyLeaseGranted': mainSchema;
	}
}
