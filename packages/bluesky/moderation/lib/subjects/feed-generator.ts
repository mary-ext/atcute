import { moderateSubject } from '../context.ts';
import type {
	CauseSink,
	FeedGeneratorSubject,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	feed: FeedGeneratorSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.feedGenerator?.(feed, scope, sink);
};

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
	return moderateSubject(
		context,
		'feed-generator',
		feed.creator.did,
		feed.labels,
		feed.creator,
		feed,
		invokeHook,
	);
};
