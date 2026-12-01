import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.managedspace.checkAccess', {
	params: /*#__PURE__*/ v.object({
		/** OAuth client ID of the requesting app, if attested. */
		clientId: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.genericUriString()),
		repo: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.didString()),
		space: /*#__PURE__*/ v.spaceRefString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			read: /*#__PURE__*/ v.boolean(),
			write: /*#__PURE__*/ v.boolean(),
		}),
	},
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'com.atproto.managedspace.checkAccess': mainSchema;
	}
}
