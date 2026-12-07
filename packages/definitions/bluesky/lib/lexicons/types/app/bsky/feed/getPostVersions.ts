import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyFeedDefs from './defs.ts';

const _mainSchema = /*#__PURE__*/ v.query('app.bsky.feed.getPostVersions', {
	params: /*#__PURE__*/ v.object({
		/** Reference (AT-URI) of post record */
		uri: /*#__PURE__*/ v.resourceUriString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			uri: /*#__PURE__*/ v.resourceUriString(),
			/**
			 * Versions of the post, newest first. Includes the current version, so an unedited post has a single
			 * entry. Each view describes the version at its CID: counts and viewer state are scoped to that CID,
			 * editedAt is when that version was indexed (absent on the original), and indexedAt is the original
			 * post's.
			 */
			get versions() {
				return /*#__PURE__*/ v.array(AppBskyFeedDefs.postViewSchema);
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
		'app.bsky.feed.getPostVersions': mainSchema;
	}
}
