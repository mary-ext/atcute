import { extractDidFromUri, moderateSubject } from '../context.ts';
import type { ModerationContext, ModerationDecision, RecordSubject } from '../types.ts';

/**
 * moderates an arbitrary AT Protocol record (such as a `ProfileLinkView`) by its labels and owner
 *
 * @param record record subject to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateRecord = (record: RecordSubject, context: ModerationContext): ModerationDecision => {
	return moderateSubject({
		kind: 'record',
		subject: record,
		context,
		labels: record.labels,
		account: record.author,
		ownerDid: record.author === undefined ? extractDidFromUri(record.uri) : undefined,
	});
};
