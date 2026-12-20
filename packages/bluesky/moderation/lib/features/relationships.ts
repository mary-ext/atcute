import { type ModerationFeature, ModerationPriority, type SurfaceEffects } from '../types.ts';

const BLOCK_EFFECTS: SurfaceEffects = {
	content: { filter: true, cover: 'always' },
	profile: { filter: true, cover: 'list', media: true, badge: { view: 'alert' } },
};

/** @internal shared with temporary mutes */
export const MUTE_EFFECTS: SurfaceEffects = {
	content: { filter: true, cover: 'list', badge: { view: 'inform' } },
	profile: { filter: true, badge: { list: 'inform', view: 'alert' } },
};

/**
 * evaluates blocks and mutes from `account.viewer`
 *
 * emits `muted`, `blocking`, and `blocked-by` causes; skipped for the viewer's own account and subjects.
 *
 * @returns account relationship moderation feature
 */
export const withRelationships = (): ModerationFeature => {
	return {
		account(account, scope, sink) {
			if (scope.isMe || scope.isOwnSubject) {
				return;
			}

			const viewer = account.viewer;
			if (!viewer) {
				return;
			}

			if (viewer.muted) {
				sink({
					type: 'muted',
					subject: account.did,
					priority: ModerationPriority.Mute,
					source: viewer.mutedByList ? { type: 'list', list: viewer.mutedByList } : { type: 'direct' },
					effects: MUTE_EFFECTS,
					noOverride: false,
					downgraded: false,
				});
			}

			if (viewer.blocking) {
				sink({
					type: 'blocking',
					subject: account.did,
					priority: ModerationPriority.Blocking,
					source: viewer.blockingByList ?? null,
					effects: BLOCK_EFFECTS,
					noOverride: 'blocked',
					downgraded: false,
				});
			}

			if (viewer.blockedBy) {
				sink({
					type: 'blocked-by',
					subject: account.did,
					priority: ModerationPriority.BlockedBy,
					effects: BLOCK_EFFECTS,
					noOverride: 'blocked',
					downgraded: false,
				});
			}
		},
	};
};
