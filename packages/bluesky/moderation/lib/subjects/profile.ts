import { createScope, dispatchAccount } from '../context.ts';
import type { AccountSubject, ModerationCause, ModerationContext, ModerationDecision } from '../types.ts';

/**
 * moderates an account and its profile record
 *
 * @param account account to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateProfile = (account: AccountSubject, context: ModerationContext): ModerationDecision => {
	const causes: ModerationCause[] = [];
	const sink = (cause: ModerationCause) => {
		causes.push(cause);
	};

	const scope = createScope(context, 'profile', account.did);
	dispatchAccount(account, scope, sink);

	return causes;
};
