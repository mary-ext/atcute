import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyEmbedExternal from '../embed/external.ts';

const _mainSchema = /*#__PURE__*/ v.procedure('app.bsky.unspecced.getAtmosphereRecordViews', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * Records to fetch. Results preserve this order, including duplicates.
			 *
			 * @minLength 1
			 * @maxLength 25
			 */
			get records() {
				return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(recordRefSchema), [
					/*#__PURE__*/ v.arrayLength(1, 25),
				]);
			},
		}),
	},
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * Index-aligned with the input records. Missing or invisible roots produce empty objects. Visible roots
			 * without a supported view still return raw associations. Each result includes only its own
			 * dependencies.
			 *
			 * @maxLength 25
			 */
			get views() {
				return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(recordViewSchema), [
					/*#__PURE__*/ v.arrayLength(0, 25),
				]);
			},
		}),
	},
});
const _recordRefSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereRecordViews#recordRef'),
	),
	/**
	 * Optional CID pinning the exact record version. Omit to fetch the latest version. Unavailable pins never
	 * fall back to latest.
	 */
	cid: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.cidString()),
	/** Complete DID-based AT-URI of the record, including collection and record key. */
	uri: /*#__PURE__*/ v.resourceUriString(),
});
const _recordViewSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereRecordViews#recordView'),
	),
	/** Raw record data, index-aligned with associatedRefs. */
	associatedRecords: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(/*#__PURE__*/ v.unknown())),
	/**
	 * The selected root followed by its visible latest dependencies: a document's publication or a gallery's
	 * items and photos. Index-aligned with associatedRecords.
	 */
	get associatedRefs() {
		return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(ComAtprotoRepoStrongRef.mainSchema));
	},
	/** Hydrated view, present only when the records supply enough information to populate the required fields. */
	get view() {
		return /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.variant([
				AppBskyEmbedExternal.viewArticleSchema,
				AppBskyEmbedExternal.viewArticlePublicationSchema,
				AppBskyEmbedExternal.viewGallerySchema,
				AppBskyEmbedExternal.viewLivestreamSchema,
			]),
		);
	},
});

type main$schematype = typeof _mainSchema;
type recordRef$schematype = typeof _recordRefSchema;
type recordView$schematype = typeof _recordViewSchema;

export interface mainSchema extends main$schematype {}
export interface recordRefSchema extends recordRef$schematype {}
export interface recordViewSchema extends recordView$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const recordRefSchema = _recordRefSchema as recordRefSchema;
export const recordViewSchema = _recordViewSchema as recordViewSchema;

export interface RecordRef extends v.InferInput<typeof recordRefSchema> {}
export interface RecordView extends v.InferInput<typeof recordViewSchema> {}

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'app.bsky.unspecced.getAtmosphereRecordViews': mainSchema;
	}
}
