import { type AppBskyEmbedRecord, unwrapRecordEmbed } from '@atcute/bluesky';

import { createScope, dispatchAccount, dispatchLabels, moderateSubject } from '../context.ts';
import type { CauseSink, ModerationContext, ModerationDecision, PostSubject } from '../types.ts';

export const normalizePost = (post: PostSubject | AppBskyEmbedRecord.ViewRecord): PostSubject => {
	if ('record' in post) {
		return post;
	}

	return {
		$type: 'app.bsky.feed.defs#postView',
		uri: post.uri,
		cid: post.cid,
		author: post.author,
		record: post.value,
		embed: post.embeds?.[0],
		labels: post.labels,
		indexedAt: post.indexedAt,
		editedAt: post.editedAt,
		likeCount: post.likeCount,
		quoteCount: post.quoteCount,
		replyCount: post.replyCount,
		repostCount: post.repostCount,
	};
};

/**
 * moderates a post (or quoted post record), its author, and its quoted post
 *
 * causes from an embedded quoted post are included as downgraded (they filter lists, but do not cover or
 * badge the quoting post); pass the embedded `ViewRecord` directly to moderate the quote card itself. labels
 * and owners of external embed views are not evaluated here; use `moderateExternalView`.
 *
 * @example
 * 	const postDecision = moderatePost(post, ctx);
 * 	const quoteDecision = moderatePost(quotedViewRecord, ctx);
 *
 * @param post post view or embedded record view to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderatePost = (
	post: PostSubject | AppBskyEmbedRecord.ViewRecord,
	context: ModerationContext,
): ModerationDecision => {
	const view = normalizePost(post);
	const author = view.author;
	const causes = moderateSubject({
		kind: 'post',
		subject: view,
		context,
		labels: view.labels,
		account: author,
	});

	const link = unwrapRecordEmbed(view.embed);
	if (link) {
		const isOwnSubject = author.did === context.viewerDid;
		const downgradedSink: CauseSink = (cause) => {
			causes.push(cause.downgraded ? cause : { ...cause, downgraded: true });
		};

		switch (link.$type) {
			case 'app.bsky.embed.record#viewRecord': {
				const quoteScope = createScope(context, 'post', link.author, { isOwnSubject });
				dispatchLabels(link.labels, 'content', quoteScope, downgradedSink);
				dispatchAccount(link.author, quoteScope, downgradedSink);
				break;
			}
			case 'app.bsky.embed.record#viewBlocked': {
				const quoteScope = createScope(context, 'post', link.author, { isOwnSubject });
				dispatchAccount(link.author, quoteScope, downgradedSink);
				break;
			}
		}
	}

	return causes;
};
