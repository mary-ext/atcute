import { moderateSubject } from '../context.ts';
import type {
	CauseSink,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
	StatusSubject,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	account: StatusSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.status?.(account, scope, sink);
};

/**
 * moderates an account's live status along with the account
 *
 * @param account account whose status to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateStatus = (account: StatusSubject, context: ModerationContext): ModerationDecision => {
	return moderateSubject(
		context,
		'status',
		account.did,
		account.status?.labels,
		account,
		account,
		invokeHook,
	);
};
