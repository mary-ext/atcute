import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('tools.ozone.report.getStatGroupDetails', {
	params: /*#__PURE__*/ v.object({
		/** Last UTC calendar day to include, inclusive. Defaults to today. */
		endDate: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.datetimeString()),
		/** Moderator stat group, based on current report assignment. Requires administrator access. */
		moderatorDid: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.didString()),
		/**
		 * Queue stat group. Use -1 for unqueued reports; otherwise use a positive queue ID. Requires queue
		 * access.
		 *
		 * @minimum -1
		 */
		queueId: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(-1)]),
		),
		/**
		 * Report-type stat group. Counts only the specified reasons.
		 *
		 * @minLength 1
		 * @maxLength 100
		 */
		reportTypes: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.string()), [
				/*#__PURE__*/ v.arrayLength(1, 100),
			]),
		),
		/**
		 * First UTC calendar day to include, inclusive. Defaults to today. The range must not exceed 120 calendar
		 * days.
		 */
		startDate: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.datetimeString()),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** When the live query started. */
			computedAt: /*#__PURE__*/ v.datetimeString(),
			/** Last included UTC calendar day, at midnight. */
			endDate: /*#__PURE__*/ v.datetimeString(),
			get reportTypeBreakdown() {
				return reportTypeBreakdownSchema;
			},
			/** First included UTC calendar day, at midnight. */
			startDate: /*#__PURE__*/ v.datetimeString(),
		}),
	},
});
const _reportTypeBreakdownSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('tools.ozone.report.getStatGroupDetails#reportTypeBreakdown'),
	),
	get stats() {
		return /*#__PURE__*/ v.array(reportTypeStatsSchema);
	},
	/**
	 * Total unmuted inbound reports in this breakdown.
	 *
	 * @minimum 0
	 */
	totalCount: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
});
const _reportTypeStatsSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('tools.ozone.report.getStatGroupDetails#reportTypeStats'),
	),
	/**
	 * Unmuted reports received during the requested UTC calendar days.
	 *
	 * @minimum 0
	 */
	inboundCount: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/** Fully qualified report reason. */
	reportType: /*#__PURE__*/ v.string(),
});

type main$schematype = typeof _mainSchema;
type reportTypeBreakdown$schematype = typeof _reportTypeBreakdownSchema;
type reportTypeStats$schematype = typeof _reportTypeStatsSchema;

export interface mainSchema extends main$schematype {}
export interface reportTypeBreakdownSchema extends reportTypeBreakdown$schematype {}
export interface reportTypeStatsSchema extends reportTypeStats$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const reportTypeBreakdownSchema = _reportTypeBreakdownSchema as reportTypeBreakdownSchema;
export const reportTypeStatsSchema = _reportTypeStatsSchema as reportTypeStatsSchema;

export interface ReportTypeBreakdown extends v.InferInput<typeof reportTypeBreakdownSchema> {}
export interface ReportTypeStats extends v.InferInput<typeof reportTypeStatsSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'tools.ozone.report.getStatGroupDetails': mainSchema;
	}
}
