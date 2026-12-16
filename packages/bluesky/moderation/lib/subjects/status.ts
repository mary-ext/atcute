import { moderateSubject } from '../context.ts';
import type { ModerationContext, ModerationDecision, StatusSubject } from '../types.ts';

/**
 * moderates an account's live status along with the account
 *
 * @param account account whose status to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateStatus = (account: StatusSubject, context: ModerationContext): ModerationDecision => {
	return moderateSubject({
		kind: 'status',
		subject: account,
		context,
		labels: account.status?.labels,
		account,
	});
};
