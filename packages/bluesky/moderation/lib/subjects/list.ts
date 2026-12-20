import { extractDidFromUri, moderateSubject } from '../context.ts';
import type { ListSubject, ModerationContext, ModerationDecision } from '../types.ts';

/**
 * moderates a user list and its creator, when present
 *
 * `ListViewBasic` has no `creator`, so its owner DID is derived from `list.uri`.
 *
 * @param list list view to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateList = (list: ListSubject, context: ModerationContext): ModerationDecision => {
	const creator = 'creator' in list ? list.creator : undefined;

	return moderateSubject({
		kind: 'list',
		subject: list,
		context,
		labels: list.labels,
		account: creator,
		ownerDid: creator === undefined ? extractDidFromUri(list.uri) : undefined,
	});
};
