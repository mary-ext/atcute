import { moderateSubject } from '../context.ts';
import type {
	CauseSink,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
	StarterPackSubject,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	pack: StarterPackSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.starterPack?.(pack, scope, sink);
};

/**
 * moderates a starter pack and its creator
 *
 * @param pack starter pack view to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateStarterPack = (
	pack: StarterPackSubject,
	context: ModerationContext,
): ModerationDecision => {
	return moderateSubject(
		context,
		'starter-pack',
		pack.creator.did,
		pack.labels,
		pack.creator,
		pack,
		invokeHook,
	);
};
