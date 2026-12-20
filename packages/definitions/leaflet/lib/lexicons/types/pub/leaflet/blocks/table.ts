import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

import * as PubLeafletRichtextFacet from '../richtext/facet.ts';

const _cellSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.blocks.table#cell')),
	get facets() {
		return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(PubLeafletRichtextFacet.mainSchema));
	},
	plaintext: /*#__PURE__*/ v.string(),
});
const _mainSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.blocks.table')),
	borders: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean()),
	columnAlignments: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.array(/*#__PURE__*/ v.string<'center' | 'left' | 'right' | (string & {})>()),
	),
	headerRow: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean()),
	get rows() {
		return /*#__PURE__*/ v.array(rowSchema);
	},
	style: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string<'default' | 'striped' | (string & {})>()),
});
const _rowSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.blocks.table#row')),
	get cells() {
		return /*#__PURE__*/ v.array(cellSchema);
	},
});

type cell$schematype = typeof _cellSchema;
type main$schematype = typeof _mainSchema;
type row$schematype = typeof _rowSchema;

export interface cellSchema extends cell$schematype {}
export interface mainSchema extends main$schematype {}
export interface rowSchema extends row$schematype {}

export const cellSchema = _cellSchema as cellSchema;
export const mainSchema = _mainSchema as mainSchema;
export const rowSchema = _rowSchema as rowSchema;

export interface Cell extends v.InferInput<typeof cellSchema> {}
export interface Main extends v.InferInput<typeof mainSchema> {}
export interface Row extends v.InferInput<typeof rowSchema> {}
