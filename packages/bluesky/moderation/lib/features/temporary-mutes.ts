import type { Did } from '@atcute/lexicons';

import { type ModerationFeature, ModerationPriority } from '../types.ts';

import { MUTE_EFFECTS } from './relationships.ts';

/**
 * mutes accounts client-side in addition to AppView mutes
 *
 * emits `muted` causes; skipped for the viewer's own account and subjects.
 *
 * @param dids account DIDs to mute
 * @returns temporary mute moderation feature
 */
export const withTemporaryMutes = (dids: Iterable<Did>): ModerationFeature => {
	const muted = dids instanceof Set ? (dids as ReadonlySet<Did>) : new Set(dids);
	if (muted.size === 0) {
		return {};
	}

	return {
		account(account, scope, sink) {
			if (scope.isMe || scope.isOwnSubject) {
				return;
			}

			if (muted.has(account.did)) {
				sink({
					type: 'muted',
					subject: account.did,
					priority: ModerationPriority.Mute,
					source: { type: 'temporary' },
					effects: MUTE_EFFECTS,
					noOverride: false,
					downgraded: false,
				});
			}
		},
	};
};
