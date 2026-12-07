import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyEmbedExternal from '../embed/external.ts';

const _mainSchema = /*#__PURE__*/ v.query('app.bsky.unspecced.getAtmosphereRecordView', {
	params: /*#__PURE__*/ v.object({
		/** Optional CID pinning the exact record version at `uri`. */
		cid: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.cidString()),
		/** Complete DID-based AT-URI of the record, including collection and record key. */
		uri: /*#__PURE__*/ v.resourceUriString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			associatedRecords: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(/*#__PURE__*/ v.unknown())),
			/**
			 * StrongRefs (URI+CID) of the record itself, followed by the dependency records selected for its
			 * collection (a document's publication; a gallery's items and photos). Index-aligned with
			 * `associatedRecords`.
			 */
			get associatedRefs() {
				return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(ComAtprotoRepoStrongRef.mainSchema));
			},
			/**
			 * Hydrated view of the record. Present only when the records supply enough information to populate the
			 * required fields.
			 */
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
		'app.bsky.unspecced.getAtmosphereRecordView': mainSchema;
	}
}
