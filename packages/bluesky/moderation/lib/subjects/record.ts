import { extractDidFromUri, moderateSubject } from '../context.ts';
import type {
	CauseSink,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
	RecordSubject,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	record: RecordSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.record?.(record, scope, sink);
};

/**
 * moderates an arbitrary AT Protocol record by its labels and owner
 *
 * @param record record subject to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateRecord = (record: RecordSubject, context: ModerationContext): ModerationDecision => {
	const ownerDid = record.author?.did ?? extractDidFromUri(record.uri);

	return moderateSubject(context, 'record', ownerDid, record.labels, record.author, record, invokeHook);
};
