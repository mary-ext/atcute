import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.procedure('com.atproto.space.authorizeSpaceSync', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			clientAttestation: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			/** P-256 did:key that the credential is bound to. */
			credentialKey: /*#__PURE__*/ v.string(),
			/** Obtained from getDelegationToken. */
			delegationToken: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			/**
			 * Register an endpoint to be notified of updates to the space via notifySpaceUpdate. The registration
			 * stays active while this credential is valid. After it expires, the endpoint receives only a prompt to
			 * reauthorize, or notice of the space's deletion.
			 */
			get notify() {
				return /*#__PURE__*/ v.optional(notifySchema);
			},
			space: /*#__PURE__*/ v.spaceRefString(),
		}),
	},
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			credential: /*#__PURE__*/ v.string(),
			/** The space's current revision. Omitted before the space's first update. */
			spaceRev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
		}),
	},
});
const _notifySchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.space.authorizeSpaceSync#notify')),
	/** Base HTTPS URL that notification methods are called against. */
	endpoint: /*#__PURE__*/ v.genericUriString(),
	/**
	 * Opaque secret, included in the body of each request to the endpoint. The endpoint and token together
	 * identify the registration, so the token should stay the same across authorizations.
	 *
	 * @maxLength 512
	 */
	token: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 512)]),
});

type main$schematype = typeof _mainSchema;
type notify$schematype = typeof _notifySchema;

export interface mainSchema extends main$schematype {}
export interface notifySchema extends notify$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const notifySchema = _notifySchema as notifySchema;

export interface Notify extends v.InferInput<typeof notifySchema> {}

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'com.atproto.space.authorizeSpaceSync': mainSchema;
	}
}
