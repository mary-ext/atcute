import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.procedure('org.tangled.repo.mintLink', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * Filename sent in `Content-Disposition: attachment` on 2xx responses.
			 *
			 * @minLength 1
			 * @maxLength 255
			 */
			download: /*#__PURE__*/ v.optional(
				/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(1, 255)]),
			),
			/**
			 * Read-only method the link opens. Must be one of: org.tangled.git.getArchive,
			 * org.tangled.git.getBlame, org.tangled.git.getBlob, org.tangled.git.getBranch,
			 * org.tangled.git.getDiff, org.tangled.git.getEntry, org.tangled.git.getTag, org.tangled.git.getTree,
			 * org.tangled.git.listBranches, org.tangled.git.listCommits, org.tangled.git.listLanguages,
			 * org.tangled.git.listRefs, org.tangled.git.listTags, com.atproto.repo.describeRepo,
			 * com.atproto.repo.getRecord, com.atproto.repo.listRecords, com.atproto.sync.getBlob,
			 * com.atproto.sync.getBlocks, com.atproto.sync.getLatestCommit, com.atproto.sync.getRecord,
			 * com.atproto.sync.getRepo, com.atproto.sync.getRepoStatus, com.atproto.sync.listBlobs,
			 * org.tangled.repo.listRecordVersions, org.tangled.space.listRepoOps.
			 */
			method: /*#__PURE__*/ v.nsidString(),
			/**
			 * Query parameters object whose values are strings, integers, booleans, or arrays of those (repeated in
			 * order). At most 32 pairs and 4 KiB encoded, with no empty key or `token`.
			 */
			params: /*#__PURE__*/ v.unknown(),
			/** Repo DID. Must match the calling token's audience. */
			repo: /*#__PURE__*/ v.didString(),
		}),
	},
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** When the link expires. */
			expiresAt: /*#__PURE__*/ v.datetimeString(),
			/** The URL to open, with the token in its query. */
			url: /*#__PURE__*/ v.genericUriString(),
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
		'org.tangled.repo.mintLink': mainSchema;
	}
}
