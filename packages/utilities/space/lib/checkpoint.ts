import type { Tid } from '@atcute/lexicons/syntax';

/** minimum removal-retention window in milliseconds (72 hours) */
export const SPACE_REMOVAL_RETENTION_MS = 72 * 60 * 60 * 1000;

/** persisted sync position for a space's writer set */
export interface SpaceCheckpoint {
	/** highest processed space revision, omitted before the first update */
	readonly spaceRev?: Tid;
	/** timestamp in milliseconds when `spaceRev` was last confirmed current */
	readonly seenAt: number;
}

/** catch-up strategy for `com.atproto.space.listWriters` */
export type SpaceCatchUpMode =
	| {
			/** list writers updated after `cursor` */
			readonly type: 'since';
			/** space revision cursor */
			readonly cursor: Tid;
	  }
	| {
			/** list the whole writer set */
			readonly type: 'whole';
	  };

/** sequenced writer-set update (`repoWrite` or `repoRemoved`) */
export interface SpaceSequencedUpdate {
	/** update space revision */
	readonly spaceRev: Tid;
	/** preceding space revision, omitted on the first update */
	readonly prevSpaceRev?: Tid;
}

/** result of {@link observeSpaceUpdate} */
export type SpaceUpdateObservation =
	| {
			/** update follows the checkpoint */
			readonly type: 'in_sequence';
			/** checkpoint to persist after durably applying the update */
			readonly next: SpaceCheckpoint;
	  }
	| {
			/** update is at or before the checkpoint */
			readonly type: 'stale';
	  }
	| {
			/** one or more updates were missed */
			readonly type: 'gap';
			/** catch-up mode */
			readonly catchUp: SpaceCatchUpMode;
	  };

/** result of {@link observeSpaceAuthorization} */
export type SpaceAuthorizationObservation =
	| {
			/** checkpoint matches the authority revision */
			readonly type: 'up_to_date';
			/** checkpoint with refreshed `seenAt` */
			readonly next: SpaceCheckpoint;
	  }
	| {
			/** authority revision is behind the checkpoint */
			readonly type: 'stale';
	  }
	| {
			/** authority revision is ahead of the checkpoint */
			readonly type: 'behind';
			/** catch-up mode */
			readonly catchUp: SpaceCatchUpMode;
	  };

/** clock and retention options for checkpoint evaluation */
export interface SpaceCheckpointTimeOptions {
	/** current timestamp in milliseconds; defaults to `Date.now()` */
	readonly now?: number;
	/**
	 * maximum checkpoint age in milliseconds before requiring a full listing
	 *
	 * @default SPACE_REMOVAL_RETENTION_MS
	 */
	readonly retentionWindow?: number;
}

/**
 * plans whether catching up from `checkpoint` can resume incrementally or requires a full listing.
 *
 * falls back to `'whole'` when no revision is held or `seenAt` is older than the retention window.
 *
 * @param checkpoint persisted checkpoint, or undefined before initial sync
 * @param options clock and retention overrides
 * @returns catch-up mode
 */
export const planSpaceCatchUp = (
	checkpoint: SpaceCheckpoint | undefined,
	options?: SpaceCheckpointTimeOptions,
): SpaceCatchUpMode => {
	const now = options?.now ?? Date.now();
	const retentionWindow = options?.retentionWindow ?? SPACE_REMOVAL_RETENTION_MS;

	if (checkpoint?.spaceRev !== undefined && now - checkpoint.seenAt <= retentionWindow) {
		return { type: 'since', cursor: checkpoint.spaceRev };
	}

	return { type: 'whole' };
};

/**
 * evaluates a sequenced writer-set update against `checkpoint`.
 *
 * only pass `repoWrite` and `repoRemoved` updates; handle control events with
 * {@link observeSpaceAuthorization}.
 *
 * @param checkpoint persisted checkpoint, or undefined before initial sync
 * @param update sequenced update
 * @param options clock and retention overrides
 * @returns update observation
 */
export const observeSpaceUpdate = (
	checkpoint: SpaceCheckpoint | undefined,
	update: SpaceSequencedUpdate,
	options?: SpaceCheckpointTimeOptions,
): SpaceUpdateObservation => {
	const held = checkpoint?.spaceRev;
	if (held !== undefined && update.spaceRev <= held) {
		return { type: 'stale' };
	}

	if (update.prevSpaceRev === held) {
		return {
			type: 'in_sequence',
			next: {
				spaceRev: update.spaceRev,
				seenAt: options?.now ?? Date.now(),
			},
		};
	}

	return {
		type: 'gap',
		catchUp: planSpaceCatchUp(checkpoint, options),
	};
};

/**
 * evaluates the `spaceRev` from `com.atproto.space.authorizeSpaceSync` against `checkpoint`
 *
 * @param checkpoint persisted checkpoint, or undefined before initial sync
 * @param spaceRev space revision from `authorizeSpaceSync`
 * @param options clock and retention overrides
 * @returns authorization observation
 */
export const observeSpaceAuthorization = (
	checkpoint: SpaceCheckpoint | undefined,
	spaceRev: Tid | undefined,
	options?: SpaceCheckpointTimeOptions,
): SpaceAuthorizationObservation => {
	const now = options?.now ?? Date.now();
	const held = checkpoint?.spaceRev;

	if (spaceRev === undefined) {
		if (held !== undefined) {
			return { type: 'stale' };
		}

		return {
			type: 'up_to_date',
			next: { seenAt: now },
		};
	}

	if (held !== undefined) {
		if (spaceRev < held) {
			return { type: 'stale' };
		}

		if (spaceRev === held) {
			return {
				type: 'up_to_date',
				next: { spaceRev: held, seenAt: now },
			};
		}
	}

	return {
		type: 'behind',
		catchUp: planSpaceCatchUp(checkpoint, options),
	};
};

/**
 * advances `checkpoint` monotonically after a listing or sync pass.
 *
 * keeps the higher of `checkpoint.spaceRev` and `spaceRev`, and refreshes `seenAt` to `now`.
 *
 * @param checkpoint persisted checkpoint, or undefined before initial sync
 * @param spaceRev highest observed space revision
 * @param options clock override
 * @returns updated checkpoint
 */
export const advanceSpaceCheckpoint = (
	checkpoint: SpaceCheckpoint | undefined,
	spaceRev: Tid | undefined,
	options?: {
		/** current timestamp in milliseconds; defaults to `Date.now()` */
		readonly now?: number;
	},
): SpaceCheckpoint => {
	const now = options?.now ?? Date.now();
	const held = checkpoint?.spaceRev;

	let nextRev = held;
	if (spaceRev !== undefined && (held === undefined || spaceRev > held)) {
		nextRev = spaceRev;
	}

	if (nextRev !== undefined) {
		return { spaceRev: nextRev, seenAt: now };
	}

	return { seenAt: now };
};
