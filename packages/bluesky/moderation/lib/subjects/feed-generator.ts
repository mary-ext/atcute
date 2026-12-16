import { moderateSubject } from '../context.ts';
import type { FeedGeneratorSubject, ModerationContext, ModerationDecision } from '../types.ts';

/**
 * moderates a feed generator and its creator
 *
 * @param feed feed generator view to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateFeedGenerator = (
	feed: FeedGeneratorSubject,
	context: ModerationContext,
): ModerationDecision => {
	return moderateSubject({
		kind: 'feed-generator',
		subject: feed,
		context,
		labels: feed.labels,
		account: feed.creator,
	});
};
