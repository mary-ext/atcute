import type { Tid } from '@atcute/lexicons/syntax';

/** minimum duration in milliseconds that a space host retains removed writers (72 hours) */
export const SPACE_REMOVAL_RETENTION_MS = 72 * 60 * 60 * 1000;

/** persisted sync position for a space's writer set */
export interface SpaceCheckpoint {
	/** highest `spaceRev` durably processed; omitted before the space's first update */
	readonly spaceRev?: Tid;
	/** Unix epoch milliseconds when the syncer last confirmed it was in step at `spaceRev` */
	readonly seenAt: number;
}

/** how to query `com.atproto.space.listWriters` when catching up a space */
export type SpaceCatchUpMode =
	| {
			/** list writers updated after `cursor` */
			readonly type: 'since';
			/** space revision cursor to pass to `listWriters` */
			readonly cursor: Tid;
	  }
	| {
			/** list the whole writer set and drop any locally stored repo it does not name as active */
			readonly type: 'whole';
	  };

/** sequenced writer-set update (`repoWrite` or `repoRemoved`) carrying `spaceRev` and optional `prevSpaceRev` */
export interface SpaceSequencedUpdate {
	/** space revision assigned to this update */
	readonly spaceRev: Tid;
	/** space revision immediately preceding this update, omitted on the space's first update */
	readonly prevSpaceRev?: Tid;
}

/** result of evaluating a sequenced writer-set update against a {@link SpaceCheckpoint} */
export type SpaceUpdateObservation =
	| {
			/** update directly follows the checkpoint; apply it, then persist `next` */
			readonly type: 'in_sequence';
			/** next checkpoint to persist after durably applying the update */
			readonly next: SpaceCheckpoint;
	  }
	| {
			/** update is at or before the checkpoint; ignore without moving the checkpoint */
			readonly type: 'stale';
	  }
	| {
			/** one or more updates were missed; catch up via `listWriters` using `catchUp` */
			readonly type: 'gap';
			/** recommended catch-up listing mode */
			readonly catchUp: SpaceCatchUpMode;
	  };

/** result of evaluating an `authorizeSpaceSync` `spaceRev` against a {@link SpaceCheckpoint} */
export type SpaceAuthorizationObservation =
	| {
			/**
			 * checkpoint matches the authority's revision (or the space has no updates yet); persist `next` to
			 * refresh `seenAt`
			 */
			readonly type: 'up_to_date';
			/** checkpoint with refreshed `seenAt` */
			readonly next: SpaceCheckpoint;
	  }
	| {
			/**
			 * authority revision is behind the checkpoint (e.g. cached credential or concurrent update); keep the
			 * existing checkpoint
			 */
			readonly type: 'stale';
	  }
	| {
			/** authority revision is ahead of the checkpoint; catch up via `listWriters` using `catchUp` */
			readonly type: 'behind';
			/** recommended catch-up listing mode */
			readonly catchUp: SpaceCatchUpMode;
	  };

/** clock and retention options for space checkpoint evaluation */
export interface SpaceCheckpointTimeOptions {
	/** current time in Unix epoch milliseconds (defaults to `Date.now()`) */
	readonly now?: number;
	/**
	 * maximum checkpoint age in milliseconds before falling back to a full listing (defaults to
	 * {@link SPACE_REMOVAL_RETENTION_MS})
	 */
	readonly retentionWindow?: number;
}

/**
 * decides whether catching up from `checkpoint` can resume incrementally with `listWriters(cursor)` or must
 * list the whole writer set because no revision is held or `seenAt` is older than the 72-hour
 * removal-retention window.
 *
 * @param checkpoint persisted space checkpoint, or `undefined` before initial sync
 * @param options optional clock and retention window overrides
 * @returns catch-up mode indicating either an incremental `since` cursor or a `whole` listing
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
 * evaluates a sequenced writer-set update (`repoWrite` or `repoRemoved`) against `checkpoint`.
 *
 * do not pass control events such as `registrationExpired` or `spaceDeleted`; handle those by reauthorizing
 * with the space authority and passing the returned `spaceRev` to {@link observeSpaceAuthorization}.
 *
 * when `'in_sequence'` is returned, persist `next` only after durably applying the update so a failed pull or
 * crash does not skip it.
 *
 * @param checkpoint persisted space checkpoint, or `undefined` before initial sync
 * @param update sequenced writer-set update carrying `spaceRev` and optional `prevSpaceRev`
 * @param options optional clock and retention window overrides
 * @returns observation indicating whether the update is in sequence, stale, or follows a gap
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
 * evaluates the `spaceRev` returned by `com.atproto.space.authorizeSpaceSync` against `checkpoint`.
 *
 * @param checkpoint persisted space checkpoint, or `undefined` before initial sync
 * @param spaceRev current space revision returned by `authorizeSpaceSync`, or `undefined` if omitted
 * @param options optional clock and retention window overrides
 * @returns observation indicating whether the checkpoint is up to date, ahead of a stale response, or behind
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
 * produces an updated checkpoint after a listing or sync pass finishes.
 *
 * `spaceRev` never moves backwards: the higher of `checkpoint.spaceRev` and `spaceRev` is kept (or omitted if
 * neither is present), and `seenAt` is refreshed to `now`. refreshing `seenAt` even when `spaceRev` is older
 * or omitted ensures a full listing after garbage collection does not remain stuck past the retention
 * window.
 *
 * @param checkpoint persisted space checkpoint, or `undefined` before initial sync
 * @param spaceRev highest space revision observed, or `undefined` if no entries were returned
 * @param options optional clock override
 * @returns monotonic checkpoint to persist once the corresponding repo sync work is durable
 */
export const advanceSpaceCheckpoint = (
	checkpoint: SpaceCheckpoint | undefined,
	spaceRev: Tid | undefined,
	options?: { readonly now?: number },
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
