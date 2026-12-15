import { unwrapRecordEmbed } from '@atcute/bluesky';

import { createScope, dispatchAccount, dispatchLabels, moderateSubject } from '../context.ts';
import type {
	CauseSink,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
	PostSubject,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	post: PostSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.post?.(post, scope, sink);
};

/**
 * moderates a post, its author, and its quoted post (as downgraded causes)
 *
 * @param post post to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderatePost = (post: PostSubject, context: ModerationContext): ModerationDecision => {
	const author = post.author;
	const causes = moderateSubject(context, 'post', author.did, post.labels, author, post, invokeHook);

	const link = unwrapRecordEmbed(post.embed);
	if (link) {
		const isOwnSubject = author.did === context.viewerDid;
		const downgradedSink: CauseSink = (cause) => {
			causes.push(cause.downgraded ? cause : { ...cause, downgraded: true });
		};

		switch (link.$type) {
			case 'app.bsky.embed.record#viewRecord': {
				const quoteScope = createScope(context, 'post', link.author.did, isOwnSubject);
				dispatchLabels(link.labels, 'content', quoteScope, downgradedSink);
				dispatchAccount(link.author, quoteScope, downgradedSink);
				break;
			}
			case 'app.bsky.embed.record#viewBlocked': {
				const quoteScope = createScope(context, 'post', link.author.did, isOwnSubject);
				dispatchAccount(link.author, quoteScope, downgradedSink);
				break;
			}
		}
	}

	return causes;
};
