import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as OrgTangledTempRepoGetRepoByName from '../repo/getRepoByName.ts';

const _actorDocSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.identity.resolveActor#actorDoc')),
	did: /*#__PURE__*/ v.didString(),
	handle: /*#__PURE__*/ v.handleString(),
	pds: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.genericUriString()),
	signing_key: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
});
const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.identity.resolveActor', {
	params: /*#__PURE__*/ v.object({
		identifier: /*#__PURE__*/ v.actorIdentifierString(),
		/** Repository name, when identifier is the owner. */
		name: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get actor() {
				return actorDocSchema;
			},
			get repo() {
				return /*#__PURE__*/ v.optional(repoViewSchema);
			},
		}),
	},
});
const _repoViewSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.identity.resolveActor#repoView')),
	cid: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.cidString()),
	get git() {
		return /*#__PURE__*/ v.optional(OrgTangledTempRepoGetRepoByName.gitInfoSchema);
	},
	/**
	 * Host of the knot named by the #tangled_knot service in the repo's DID document. Absent when it names
	 * none.
	 */
	knot: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
	uri: /*#__PURE__*/ v.resourceUriString(),
	/** Embedded org.tangled.repo.manifest record. */
	value: /*#__PURE__*/ v.unknown(),
});

type actorDoc$schematype = typeof _actorDocSchema;
type main$schematype = typeof _mainSchema;
type repoView$schematype = typeof _repoViewSchema;

export interface actorDocSchema extends actorDoc$schematype {}
export interface mainSchema extends main$schematype {}
export interface repoViewSchema extends repoView$schematype {}

export const actorDocSchema = _actorDocSchema as actorDocSchema;
export const mainSchema = _mainSchema as mainSchema;
export const repoViewSchema = _repoViewSchema as repoViewSchema;

export interface ActorDoc extends v.InferInput<typeof actorDocSchema> {}
export interface RepoView extends v.InferInput<typeof repoViewSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.temp.identity.resolveActor': mainSchema;
	}
}
