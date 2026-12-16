import { moderateSubject } from '../context.ts';
import type { ModerationContext, ModerationDecision, StarterPackSubject } from '../types.ts';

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
	return moderateSubject({
		kind: 'starter-pack',
		subject: pack,
		context,
		labels: pack.labels,
		account: pack.creator,
	});
};
