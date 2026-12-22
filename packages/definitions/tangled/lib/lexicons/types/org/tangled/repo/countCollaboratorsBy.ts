import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('org.tangled.repo.countCollaboratorsBy', {
	params: /*#__PURE__*/ v.object({
		/** Actor DID whose collaborator authorings to list. */
		subject: /*#__PURE__*/ v.didString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * Total number of matching records.
			 *
			 * @minimum 0
			 */
			count: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
			/**
			 * Number of distinct authors among the matching records.
			 *
			 * @minimum 0
			 */
			distinctAuthors: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [
				/*#__PURE__*/ v.integerRange(0),
			]),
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
		'org.tangled.repo.countCollaboratorsBy': mainSchema;
	}
}
