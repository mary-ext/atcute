import type { AppBskyEmbedRecord } from '@atcute/bluesky';

import { extractDidFromUri, moderateSubject } from '../context.ts';
import type { ExternalViewSubject, ModerationContext, ModerationDecision, PostSubject } from '../types.ts';

import { normalizePost } from './post.ts';

/** options for {@link moderateExternalView} */
export interface ModerateExternalViewOptions {
	/**
	 * post (or quoted post record) embedding the view
	 *
	 * rules that depend on ownership or following then consider the post's author, and keywords in card text
	 * that `moderatePost` already checks are not matched again. omit for standalone views, such as composer
	 * previews.
	 */
	post?: PostSubject | AppBskyEmbedRecord.ViewRecord | undefined;
}

/**
 * moderates an external embed view and its backing owner profile, when present in `associatedProfiles`
 *
 * `moderatePost` does not evaluate labels on external embed views; combine covers with `mergeCovers`.
 *
 * @example
 * 	const postMedia = resolveContent(moderatePost(post, ctx), 'view').media;
 * 	const ext = resolveContent(moderateExternalView(embed.external, ctx, { post }), 'view');
 * 	const cardCover = mergeCovers(postMedia, ext.cover, ext.media);
 *
 * @param view external embed view to moderate
 * @param context moderation context
 * @param options embedding post, if any
 * @returns moderation decision
 */
export const moderateExternalView = (
	view: ExternalViewSubject,
	context: ModerationContext,
	{ post }: ModerateExternalViewOptions = {},
): ModerationDecision => {
	const ownerDid = extractDidFromUri(view.associatedRefs?.[0]?.uri);
	const owner =
		ownerDid !== undefined ? view.associatedProfiles?.find((profile) => profile.did === ownerDid) : undefined;

	return moderateSubject({
		kind: 'external-view',
		subject: view,
		context,
		ownerDid,
		labels: view.labels,
		account: owner,
		post: post !== undefined ? normalizePost(post) : undefined,
	});
};
