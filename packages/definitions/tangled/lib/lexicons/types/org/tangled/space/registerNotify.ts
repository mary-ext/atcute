import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.procedure('org.tangled.space.registerNotify', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * HTTPS base URL for this instance.
			 *
			 * @maxLength 2048
			 */
			endpoint: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [
				/*#__PURE__*/ v.stringLength(0, 2048),
			]),
			/**
			 * At least 16 random bytes as unpadded base64url. The knot or mirror sends it back through
			 * confirmNotify to check the endpoint is yours. Registering again with the same token changes nothing.
			 *
			 * @maxLength 128
			 */
			token: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 128)]),
		}),
	},
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** Whether this call installed a new registration. */
			created: /*#__PURE__*/ v.boolean(),
		}),
	},
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'org.tangled.space.registerNotify': mainSchema;
	}
}
