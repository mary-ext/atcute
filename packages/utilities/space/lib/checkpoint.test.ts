import type { Tid } from '@atcute/lexicons/syntax';

import { describe, expect, it } from 'vitest';

import {
	SPACE_REMOVAL_RETENTION_MS,
	type SpaceCheckpoint,
	advanceSpaceCheckpoint,
	observeSpaceAuthorization,
	observeSpaceUpdate,
	planSpaceCatchUp,
} from './checkpoint.ts';

const REV_A: Tid = '3lzdcxyz2ab2c';
const REV_B: Tid = '3lzdcxyz3ab2c';
const REV_C: Tid = '3lzdcxyz4ab2c';
const NOW = 1_794_843_240_000;

describe('planSpaceCatchUp', () => {
	it('returns whole when checkpoint is missing or has no spaceRev', () => {
		expect(planSpaceCatchUp(undefined, { now: NOW })).toEqual({ type: 'whole' });
		expect(planSpaceCatchUp({ seenAt: NOW }, { now: NOW })).toEqual({ type: 'whole' });
	});

	it('returns since within retention and whole past retention', () => {
		expect(SPACE_REMOVAL_RETENTION_MS).toBe(72 * 60 * 60 * 1000);

		const checkpoint: SpaceCheckpoint = { spaceRev: REV_A, seenAt: NOW };
		const boundary = NOW + SPACE_REMOVAL_RETENTION_MS;

		expect(planSpaceCatchUp(checkpoint, { now: boundary })).toEqual({ type: 'since', cursor: REV_A });
		expect(planSpaceCatchUp(checkpoint, { now: boundary + 1 })).toEqual({ type: 'whole' });
		// clock running behind checkpoint is not older than retention
		expect(planSpaceCatchUp(checkpoint, { now: NOW - 60_000 })).toEqual({ type: 'since', cursor: REV_A });
		// custom retentionWindow override
		expect(planSpaceCatchUp(checkpoint, { now: NOW + 10_000, retentionWindow: 5_000 })).toEqual({
			type: 'whole',
		});
		// NaN seenAt falls back safely to whole
		expect(planSpaceCatchUp({ spaceRev: REV_A, seenAt: Number.NaN }, { now: NOW })).toEqual({
			type: 'whole',
		});
	});
});

describe('observeSpaceUpdate', () => {
	it('advances on in-sequence updates without mutating input checkpoint', () => {
		const initial: SpaceCheckpoint = { spaceRev: REV_A, seenAt: NOW };
		const obs1 = observeSpaceUpdate(initial, { spaceRev: REV_B, prevSpaceRev: REV_A }, { now: NOW + 5_000 });
		expect(obs1).toEqual({
			type: 'in_sequence',
			next: { spaceRev: REV_B, seenAt: NOW + 5_000 },
		});
		expect(initial).toEqual({ spaceRev: REV_A, seenAt: NOW });

		// space's first update has no prevSpaceRev
		const first = observeSpaceUpdate(undefined, { spaceRev: REV_A }, { now: NOW + 1_000 });
		expect(first).toEqual({
			type: 'in_sequence',
			next: { spaceRev: REV_A, seenAt: NOW + 1_000 },
		});

		// empty checkpoint (seen an empty space) also accepts first update with no prevSpaceRev
		const fromEmpty = observeSpaceUpdate({ seenAt: NOW }, { spaceRev: REV_A }, { now: NOW + 1_000 });
		expect(fromEmpty).toEqual({
			type: 'in_sequence',
			next: { spaceRev: REV_A, seenAt: NOW + 1_000 },
		});
	});

	it('classifies updates at or before the checkpoint as stale even if prevSpaceRev differs', () => {
		const checkpoint: SpaceCheckpoint = { spaceRev: REV_B, seenAt: NOW };

		expect(
			observeSpaceUpdate(checkpoint, { spaceRev: REV_B, prevSpaceRev: REV_A }, { now: NOW + 5_000 }),
		).toEqual({ type: 'stale' });
		expect(
			observeSpaceUpdate(checkpoint, { spaceRev: REV_A, prevSpaceRev: undefined }, { now: NOW + 5_000 }),
		).toEqual({ type: 'stale' });
		// reordered/duplicate older update with an earlier prevSpaceRev is still stale, not a gap
		expect(
			observeSpaceUpdate(
				{ spaceRev: REV_C, seenAt: NOW },
				{ spaceRev: REV_B, prevSpaceRev: REV_A },
				{ now: NOW + 5_000 },
			),
		).toEqual({ type: 'stale' });
	});

	it('reports gap with since or whole catch-up mode when prevSpaceRev does not match', () => {
		const checkpoint: SpaceCheckpoint = { spaceRev: REV_A, seenAt: NOW };

		// missed REV_B
		expect(
			observeSpaceUpdate(checkpoint, { spaceRev: REV_C, prevSpaceRev: REV_B }, { now: NOW + 5_000 }),
		).toEqual({
			type: 'gap',
			catchUp: { type: 'since', cursor: REV_A },
		});

		// missing prevSpaceRev when a prior revision is held is also a gap
		expect(observeSpaceUpdate(checkpoint, { spaceRev: REV_C }, { now: NOW + 5_000 })).toEqual({
			type: 'gap',
			catchUp: { type: 'since', cursor: REV_A },
		});

		// gap past retention falls back to whole
		expect(
			observeSpaceUpdate(
				checkpoint,
				{ spaceRev: REV_C, prevSpaceRev: REV_B },
				{ now: NOW + SPACE_REMOVAL_RETENTION_MS + 1 },
			),
		).toEqual({
			type: 'gap',
			catchUp: { type: 'whole' },
		});

		// update with prevSpaceRev when no checkpoint exists needs whole
		expect(observeSpaceUpdate(undefined, { spaceRev: REV_B, prevSpaceRev: REV_A }, { now: NOW })).toEqual({
			type: 'gap',
			catchUp: { type: 'whole' },
		});
	});
});

describe('observeSpaceAuthorization', () => {
	it('handles empty space without spaceRev', () => {
		expect(observeSpaceAuthorization(undefined, undefined, { now: NOW })).toEqual({
			type: 'up_to_date',
			next: { seenAt: NOW },
		});
		expect(observeSpaceAuthorization({ seenAt: NOW - 1_000 }, undefined, { now: NOW })).toEqual({
			type: 'up_to_date',
			next: { seenAt: NOW },
		});
		// if we already hold a revision, an omitted spaceRev is treated as stale rather than regressing
		expect(
			observeSpaceAuthorization({ spaceRev: REV_A, seenAt: NOW }, undefined, { now: NOW + 5_000 }),
		).toEqual({ type: 'stale' });
	});

	it('refreshes seenAt on matching revision, ignores stale revisions, and flags ahead revisions as behind', () => {
		const checkpoint: SpaceCheckpoint = { spaceRev: REV_B, seenAt: NOW };

		expect(observeSpaceAuthorization(checkpoint, REV_B, { now: NOW + 5_000 })).toEqual({
			type: 'up_to_date',
			next: { spaceRev: REV_B, seenAt: NOW + 5_000 },
		});

		// cached credential or concurrent renewal lagging behind checkpoint is stale, not behind
		expect(observeSpaceAuthorization(checkpoint, REV_A, { now: NOW + 5_000 })).toEqual({ type: 'stale' });

		// ahead within retention -> since
		expect(observeSpaceAuthorization(checkpoint, REV_C, { now: NOW + 5_000 })).toEqual({
			type: 'behind',
			catchUp: { type: 'since', cursor: REV_B },
		});

		// ahead past retention -> whole
		expect(
			observeSpaceAuthorization(checkpoint, REV_C, { now: NOW + SPACE_REMOVAL_RETENTION_MS + 1 }),
		).toEqual({
			type: 'behind',
			catchUp: { type: 'whole' },
		});

		// initial sync with updates present -> whole
		expect(observeSpaceAuthorization(undefined, REV_A, { now: NOW })).toEqual({
			type: 'behind',
			catchUp: { type: 'whole' },
		});
	});
});

describe('advanceSpaceCheckpoint', () => {
	it('advances monotonically and refreshes seenAt on empty listings', () => {
		expect(advanceSpaceCheckpoint(undefined, undefined, { now: NOW })).toEqual({ seenAt: NOW });
		expect(advanceSpaceCheckpoint(undefined, REV_A, { now: NOW })).toEqual({ spaceRev: REV_A, seenAt: NOW });

		const checkpoint: SpaceCheckpoint = { spaceRev: REV_B, seenAt: NOW };

		// empty incremental listing keeps spaceRev and refreshes seenAt
		expect(advanceSpaceCheckpoint(checkpoint, undefined, { now: NOW + 5_000 })).toEqual({
			spaceRev: REV_B,
			seenAt: NOW + 5_000,
		});

		// equal spaceRev refreshes seenAt
		expect(advanceSpaceCheckpoint(checkpoint, REV_B, { now: NOW + 5_000 })).toEqual({
			spaceRev: REV_B,
			seenAt: NOW + 5_000,
		});

		// newer spaceRev moves forward
		expect(advanceSpaceCheckpoint(checkpoint, REV_C, { now: NOW + 9_000 })).toEqual({
			spaceRev: REV_C,
			seenAt: NOW + 9_000,
		});

		// older spaceRev preserves held spaceRev while refreshing seenAt (e.g. full sweep after GC)
		expect(advanceSpaceCheckpoint(checkpoint, REV_A, { now: NOW + 5_000 })).toEqual({
			spaceRev: REV_B,
			seenAt: NOW + 5_000,
		});
	});

	it('uses Date.now() and SPACE_REMOVAL_RETENTION_MS when options are omitted', () => {
		const recent: SpaceCheckpoint = { spaceRev: REV_A, seenAt: Date.now() };
		expect(planSpaceCatchUp(recent)).toEqual({ type: 'since', cursor: REV_A });

		const updateObs = observeSpaceUpdate(recent, { spaceRev: REV_B, prevSpaceRev: REV_A });
		expect(updateObs.type).toBe('in_sequence');
		if (updateObs.type === 'in_sequence') {
			expect(updateObs.next.spaceRev).toBe(REV_B);
			expect(updateObs.next.seenAt).toBeGreaterThanOrEqual(recent.seenAt);
		}

		const authObs = observeSpaceAuthorization(recent, REV_A);
		expect(authObs.type).toBe('up_to_date');
		if (authObs.type === 'up_to_date') {
			expect(authObs.next.seenAt).toBeGreaterThanOrEqual(recent.seenAt);
		}

		const advanced = advanceSpaceCheckpoint(recent, REV_B);
		expect(advanced.spaceRev).toBe(REV_B);
		expect(advanced.seenAt).toBeGreaterThanOrEqual(recent.seenAt);
	});
});
