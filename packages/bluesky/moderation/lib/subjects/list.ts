import { extractDidFromUri, moderateSubject } from '../context.ts';
import type {
	CauseSink,
	ListSubject,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	list: ListSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.list?.(list, scope, sink);
};

/**
 * moderates a user list and its creator, when present
 *
 * @param list list view to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateList = (list: ListSubject, context: ModerationContext): ModerationDecision => {
	const creator = 'creator' in list ? list.creator : undefined;
	const ownerDid = creator !== undefined ? creator.did : extractDidFromUri(list.uri);

	return moderateSubject(context, 'list', ownerDid, list.labels, creator, list, invokeHook);
};
