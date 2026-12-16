import { unwrapRecordEmbed } from '@atcute/bluesky';

import { createScope, dispatchAccount, dispatchLabels, moderateSubject } from '../context.ts';
import type { CauseSink, ModerationContext, ModerationDecision, PostSubject } from '../types.ts';

/**
 * moderates a post, its author, and its quoted post (as downgraded causes)
 *
 * @param post post to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderatePost = (post: PostSubject, context: ModerationContext): ModerationDecision => {
	const author = post.author;
	const causes = moderateSubject({
		kind: 'post',
		subject: post,
		context,
		labels: post.labels,
		account: author,
	});

	const link = unwrapRecordEmbed(post.embed);
	if (link) {
		const isOwnSubject = author.did === context.viewerDid;
		const downgradedSink: CauseSink = (cause) => {
			causes.push(cause.downgraded ? cause : { ...cause, downgraded: true });
		};

		switch (link.$type) {
			case 'app.bsky.embed.record#viewRecord': {
				const quoteScope = createScope(context, 'post', link.author, isOwnSubject);
				dispatchLabels(link.labels, 'content', quoteScope, downgradedSink);
				dispatchAccount(link.author, quoteScope, downgradedSink);
				break;
			}
			case 'app.bsky.embed.record#viewBlocked': {
				const quoteScope = createScope(context, 'post', link.author, isOwnSubject);
				dispatchAccount(link.author, quoteScope, downgradedSink);
				break;
			}
		}
	}

	return causes;
};
