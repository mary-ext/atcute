import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoSpaceDefs from './defs.ts';

const _mainSchema = /*#__PURE__*/ v.procedure('com.atproto.space.notifySpaceUpdate', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			space: /*#__PURE__*/ v.spaceRefString(),
			/**
			 * The token the endpoint was registered with.
			 *
			 * @maxLength 512
			 */
			token: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 512)]),
			get update() {
				return /*#__PURE__*/ v.variant([
					ComAtprotoSpaceDefs.repoRemovedSchema,
					ComAtprotoSpaceDefs.repoWriteSchema,
					registrationExpiredSchema,
					spaceDeletedSchema,
				]);
			},
		}),
	},
	output: null,
});
const _registrationExpiredSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('com.atproto.space.notifySpaceUpdate#registrationExpired'),
	),
	spaceRev: /*#__PURE__*/ v.tidString(),
});
const _spaceDeletedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('com.atproto.space.notifySpaceUpdate#spaceDeleted'),
	),
});

type main$schematype = typeof _mainSchema;
type registrationExpired$schematype = typeof _registrationExpiredSchema;
type spaceDeleted$schematype = typeof _spaceDeletedSchema;

export interface mainSchema extends main$schematype {}
export interface registrationExpiredSchema extends registrationExpired$schematype {}
export interface spaceDeletedSchema extends spaceDeleted$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const registrationExpiredSchema = _registrationExpiredSchema as registrationExpiredSchema;
export const spaceDeletedSchema = _spaceDeletedSchema as spaceDeletedSchema;

export interface RegistrationExpired extends v.InferInput<typeof registrationExpiredSchema> {}
export interface SpaceDeleted extends v.InferInput<typeof spaceDeletedSchema> {}

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'com.atproto.space.notifySpaceUpdate': mainSchema;
	}
}
