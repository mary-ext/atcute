import { moderateSubject } from '../context.ts';
import type { ModerationContext, ModerationDecision, NotificationSubject } from '../types.ts';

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
	return moderateSubject({
		kind: 'notification',
		subject: notification,
		context,
		labels: notification.labels,
		account: notification.author,
	});
};
