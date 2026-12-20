import { extractDidFromUri, moderateSubject } from '../context.ts';
import type { ExternalViewSubject, ModerationContext, ModerationDecision } from '../types.ts';

/**
 * moderates an external embed view and its backing owner profile, when present in `associatedProfiles`
 *
 * `moderatePost` does not evaluate labels on external embed views; combine covers with `mergeCovers`.
 *
 * @param view external embed view to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateExternalView = (
	view: ExternalViewSubject,
	context: ModerationContext,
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
	});
};
