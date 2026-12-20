import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as OrgTangledLabelDefs from '../../label/defs.ts';
import * as OrgTangledMarkupMarkdown from '../../markup/markdown.ts';
import * as OrgTangledTrackDefs from '../../track/defs.ts';

const _eventAssignedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.track.listTicketEvents#eventAssigned'),
	),
	actor: /*#__PURE__*/ v.didString(),
	added: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString())),
	createdAt: /*#__PURE__*/ v.datetimeString(),
	removed: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString())),
});
const _eventLabeledSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.track.listTicketEvents#eventLabeled'),
	),
	actor: /*#__PURE__*/ v.didString(),
	get added() {
		return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(OrgTangledLabelDefs.labelTokenSchema));
	},
	createdAt: /*#__PURE__*/ v.datetimeString(),
	get removed() {
		return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(OrgTangledLabelDefs.labelTokenSchema));
	},
});
const _eventMentionedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.track.listTicketEvents#eventMentioned'),
	),
	actor: /*#__PURE__*/ v.didString(),
	createdAt: /*#__PURE__*/ v.datetimeString(),
	/** The record that mentions this ticket. */
	get subject() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
});
const _eventStateChangedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.track.listTicketEvents#eventStateChanged'),
	),
	actor: /*#__PURE__*/ v.didString(),
	createdAt: /*#__PURE__*/ v.datetimeString(),
	get state() {
		return OrgTangledTrackDefs.ticketStateSchema;
	},
});
const _eventTitleChangedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.track.listTicketEvents#eventTitleChanged'),
	),
	actor: /*#__PURE__*/ v.didString(),
	createdAt: /*#__PURE__*/ v.datetimeString(),
	get from() {
		return OrgTangledMarkupMarkdown.inlineSchema;
	},
	get to() {
		return OrgTangledMarkupMarkdown.inlineSchema;
	},
});
const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.track.listTicketEvents', {
	params: /*#__PURE__*/ v.object({
		/** Pagination cursor */
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/**
		 * Maximum number of events to return in this page
		 *
		 * @default 100
		 * @minimum 1
		 * @maximum 1000
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 1000)]),
			100,
		),
		/** AT-URI of ticket. */
		ticket: /*#__PURE__*/ v.resourceUriString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** Cursor for the next page, absent when the last page is reached */
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			/** @maxLength 1000 */
			get events() {
				return /*#__PURE__*/ v.constrain(
					/*#__PURE__*/ v.array(
						/*#__PURE__*/ v.variant([
							eventAssignedSchema,
							eventLabeledSchema,
							eventMentionedSchema,
							eventStateChangedSchema,
							eventTitleChangedSchema,
						]),
					),
					[/*#__PURE__*/ v.arrayLength(0, 1000)],
				);
			},
		}),
	},
});

type eventAssigned$schematype = typeof _eventAssignedSchema;
type eventLabeled$schematype = typeof _eventLabeledSchema;
type eventMentioned$schematype = typeof _eventMentionedSchema;
type eventStateChanged$schematype = typeof _eventStateChangedSchema;
type eventTitleChanged$schematype = typeof _eventTitleChangedSchema;
type main$schematype = typeof _mainSchema;

export interface eventAssignedSchema extends eventAssigned$schematype {}
export interface eventLabeledSchema extends eventLabeled$schematype {}
export interface eventMentionedSchema extends eventMentioned$schematype {}
export interface eventStateChangedSchema extends eventStateChanged$schematype {}
export interface eventTitleChangedSchema extends eventTitleChanged$schematype {}
export interface mainSchema extends main$schematype {}

export const eventAssignedSchema = _eventAssignedSchema as eventAssignedSchema;
export const eventLabeledSchema = _eventLabeledSchema as eventLabeledSchema;
export const eventMentionedSchema = _eventMentionedSchema as eventMentionedSchema;
export const eventStateChangedSchema = _eventStateChangedSchema as eventStateChangedSchema;
export const eventTitleChangedSchema = _eventTitleChangedSchema as eventTitleChangedSchema;
export const mainSchema = _mainSchema as mainSchema;

export interface EventAssigned extends v.InferInput<typeof eventAssignedSchema> {}
export interface EventLabeled extends v.InferInput<typeof eventLabeledSchema> {}
export interface EventMentioned extends v.InferInput<typeof eventMentionedSchema> {}
export interface EventStateChanged extends v.InferInput<typeof eventStateChangedSchema> {}
export interface EventTitleChanged extends v.InferInput<typeof eventTitleChangedSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.temp.track.listTicketEvents': mainSchema;
	}
}
