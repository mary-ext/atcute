import { extractDidFromUri, moderateSubject } from '../context.ts';
import type {
	CauseSink,
	ExternalViewSubject,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	view: ExternalViewSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.externalView?.(view, scope, sink);
};

/**
 * moderates an external embed view and its backing owner profile, when present in `associatedProfiles`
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

	return moderateSubject(context, 'external-view', ownerDid, view.labels, owner, view, invokeHook);
};
