import { moderateSubject } from '../context.ts';
import type {
	CauseSink,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
	NotificationSubject,
} from '../types.ts';

const invokeHook = (
	feature: ModerationFeature,
	notification: NotificationSubject,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	feature.notification?.(notification, scope, sink);
};

/**
 * moderates a notification and its author
 *
 * @param notification notification to moderate
 * @param context moderation context
 * @returns moderation decision
 */
export const moderateNotification = (
	notification: NotificationSubject,
	context: ModerationContext,
): ModerationDecision => {
	return moderateSubject(
		context,
		'notification',
		notification.author.did,
		notification.labels,
		notification.author,
		notification,
		invokeHook,
	);
};
