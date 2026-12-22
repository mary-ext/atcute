import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as OrgTangledTempRepoGetRepoByName from './getRepoByName.ts';

const _countsSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.repo.getRepoView#counts')),
	/** @minimum 0 */
	forks: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/**
	 * Open issues.
	 *
	 * @minimum 0
	 */
	issues: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/**
	 * Open pull requests.
	 *
	 * @minimum 0
	 */
	pulls: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/**
	 * Distinct actors who starred the repository.
	 *
	 * @minimum 0
	 */
	stars: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
});
const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.repo.getRepoView', {
	params: /*#__PURE__*/ v.object({
		/** Return only redirect if the owner has a different canonical handle and the repository is visible. */
		canonicalOnly: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean()),
		name: /*#__PURE__*/ v.string(),
		owner: /*#__PURE__*/ v.actorIdentifierString(),
		/** Actor for display state. Does not grant access to a private repository. */
		viewer: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.didString()),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** False if optional metadata is incomplete. Counts are always complete. */
			complete: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean()),
			get counts() {
				return /*#__PURE__*/ v.optional(countsSchema);
			},
			get owner() {
				return /*#__PURE__*/ v.optional(ownerSchema);
			},
			/** The repository is visible without authentication. */
			public: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean()),
			redirect: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.handleString()),
			get repo() {
				return /*#__PURE__*/ v.optional(repoSchema);
			},
			repoPds: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.genericUriString()),
			get source() {
				return /*#__PURE__*/ v.optional(sourceSchema);
			},
			get viewer() {
				return /*#__PURE__*/ v.optional(viewerSchema);
			},
		}),
	},
});
const _ownerSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.repo.getRepoView#owner')),
	did: /*#__PURE__*/ v.didString(),
	handle: /*#__PURE__*/ v.handleString(),
});
const _repoSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.repo.getRepoView#repo')),
	cid: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.cidString()),
	get git() {
		return /*#__PURE__*/ v.optional(OrgTangledTempRepoGetRepoByName.gitInfoSchema);
	},
	knot: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
	uri: /*#__PURE__*/ v.resourceUriString(),
	/** Embedded org.tangled.repo.manifest record. */
	value: /*#__PURE__*/ v.unknown(),
});
const _sourceSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.repo.getRepoView#source')),
	name: /*#__PURE__*/ v.string(),
	ownerHandle: /*#__PURE__*/ v.actorIdentifierString(),
});
const _viewerSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.repo.getRepoView#viewer')),
	role: /*#__PURE__*/ v.literalEnum(['collaborator', 'none', 'owner']),
	starRkey: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.recordKeyString()),
	subscriptionRkey: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.recordKeyString()),
});

type counts$schematype = typeof _countsSchema;
type main$schematype = typeof _mainSchema;
type owner$schematype = typeof _ownerSchema;
type repo$schematype = typeof _repoSchema;
type source$schematype = typeof _sourceSchema;
type viewer$schematype = typeof _viewerSchema;

export interface countsSchema extends counts$schematype {}
export interface mainSchema extends main$schematype {}
export interface ownerSchema extends owner$schematype {}
export interface repoSchema extends repo$schematype {}
export interface sourceSchema extends source$schematype {}
export interface viewerSchema extends viewer$schematype {}

export const countsSchema = _countsSchema as countsSchema;
export const mainSchema = _mainSchema as mainSchema;
export const ownerSchema = _ownerSchema as ownerSchema;
export const repoSchema = _repoSchema as repoSchema;
export const sourceSchema = _sourceSchema as sourceSchema;
export const viewerSchema = _viewerSchema as viewerSchema;

export interface Counts extends v.InferInput<typeof countsSchema> {}
export interface Owner extends v.InferInput<typeof ownerSchema> {}
export interface Repo extends v.InferInput<typeof repoSchema> {}
export interface Source extends v.InferInput<typeof sourceSchema> {}
export interface Viewer extends v.InferInput<typeof viewerSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.temp.repo.getRepoView': mainSchema;
	}
}
