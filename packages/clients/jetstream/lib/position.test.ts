import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Position, toTimestamp } from './position.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const NOW = Date.parse('2026-12-24T12:00:00Z');
const ago = (ms: number) => (NOW - ms) * 1_000;

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

it.each([
	['2026-12-24T14:14:41.601197Z', 1_798_121_681_601_197],
	['2026-12-24T14:14:41.6Z', 1_798_121_681_600_000],
	['2026-12-24T14:14:41Z', 1_798_121_681_000_000],
	['2026-12-24T16:14:41.6011979+02:00', 1_798_121_681_601_197],
])('converts %s into a timestamp', (datetime, timestamp) => {
	expect(toTimestamp(datetime)).toBe(timestamp);
});

/** waits for events that never come, reconnecting whenever the connection goes idle */
const waitQuietly = (cursor: number | undefined, ms: number, idleTimeout = 5 * MINUTE) => {
	const position = new Position(cursor, { idleTimeout, isForeign: false });
	position.open();
	position.wait();
	passQuietly(position, ms, idleTimeout);

	return position;
};

const passQuietly = (position: Position, ms: number, idleTimeout = 5 * MINUTE) => {
	for (; ms > idleTimeout; ms -= idleTimeout) {
		vi.advanceTimersByTime(idleTimeout);
		position.close();
		position.open();
	}

	vi.advanceTimersByTime(ms);
};

/** how far the cursor is behind, in minutes */
const lagOf = (position: Position) => (Date.now() - position.cursor! / 1_000) / MINUTE;

describe('quiet streams', () => {
	it('start from when they were opened', () => {
		expect(waitQuietly(undefined, 0).cursor).toBe(ago(10_000));
	});

	it('move along, staying behind by a margin', () => {
		const position = waitQuietly(undefined, 59 * MINUTE);
		expect(position.cursor).toBe(ago(10_000));

		passQuietly(position, 2 * MINUTE);
		expect(lagOf(position)).toBe(30);
	});

	it('keep moving along', () => {
		expect(lagOf(waitQuietly(ago(HOUR), 40 * HOUR))).toBeLessThanOrEqual(60);
	});

	it.each([
		{ name: 'a timestamp', cursor: ago(12 * HOUR), minutes: 6 },
		{ name: 'a sequence, of which the age is unknown', cursor: 5, minutes: 18 },
	])('wait until past events were gone through, from $name', ({ cursor, minutes }) => {
		const position = waitQuietly(cursor, minutes * MINUTE - 1, 20 * MINUTE);
		expect(position.cursor).toBe(cursor);

		vi.advanceTimersByTime(1);
		expect(lagOf(position)).toBe(40);
	});

	it('do not move because the system was suspended', () => {
		const position = waitQuietly(ago(0), 10 * MINUTE);

		// timers don't run in the meantime
		vi.setSystemTime(Date.now() + 8 * HOUR);
		expect(position.cursor).toBe(ago(0));

		position.close();
		expect(position.cursor).toBe(ago(0));
	});

	it('stay further behind if dead connections take long to notice', () => {
		expect(lagOf(waitQuietly(undefined, 4 * HOUR, HOUR))).toBe(120);
	});

	it.each<[string, (position: Position) => void]>([
		['an event is being handled', (position) => position.receive(1)],
		['disconnected', (position) => position.close()],
	])('do not move while %s', (_name, act) => {
		const position = waitQuietly(ago(0), 0);
		act(position);
		vi.advanceTimersByTime(10 * HOUR);

		expect(position.cursor).toBe(ago(0));
	});

	it('do not move right after a slow event', () => {
		const position = waitQuietly(ago(0), 0);
		position.receive(1);
		vi.advanceTimersByTime(10 * HOUR);
		position.advance(ago(0), 1);
		position.wait();

		// the connection might've been lost hours ago
		position.close();
		expect(position.cursor).toBe(ago(0));
	});
});

const from = (cursor: number | undefined, isForeign = false) => {
	return new Position(cursor, { idleTimeout: 5 * MINUTE, isForeign });
};

describe('idleTimeout', () => {
	it.each([
		{ name: 'from the live tip', cursor: undefined, minutes: 5 },
		{ name: 'from a recent event', cursor: ago(HOUR), minutes: 5 },
		{ name: 'from an old event', cursor: ago(24 * HOUR), minutes: 13 },
		{ name: 'from an event that expired', cursor: ago(1_000 * HOUR), minutes: 19 },
		{ name: 'from a sequence', cursor: 5, minutes: 19 },
	])('leaves enough time for replaying events $name', ({ cursor, minutes }) => {
		expect(new Position(cursor, { isForeign: false }).idleTimeout).toBe(minutes * MINUTE);
	});

	it('goes back down once caught up', () => {
		const position = new Position(ago(24 * HOUR), { isForeign: false });
		position.advance(ago(0), 1);

		expect(position.idleTimeout).toBe(5 * MINUTE);
	});

	it('can be overridden', () => {
		expect(new Position(5, { idleTimeout: 30_000, isForeign: false }).idleTimeout).toBe(30_000);
	});
});

describe('resuming', () => {
	it('uses sequences until leaving the server, then allows for clock differences', () => {
		const position = from(ago(0));
		expect(position.resumeFrom).toBe(ago(0));

		position.advance(ago(5), 7);
		expect(position.resumeFrom).toBe(7);
		expect(position.cursor).toBe(ago(5));

		position.leaveServer();
		expect(position.resumeFrom).toBe(ago(10_005));
		expect(position.cursor).toBe(ago(5));
	});

	it('allows for clock differences if the server is not known', () => {
		expect(from(ago(0), true).resumeFrom).toBe(ago(10_000));
		expect(from(5, true).resumeFrom).toBe(5);
		expect(from(undefined, true).resumeFrom).toBeUndefined();
	});

	it('is only possible from another server with a timestamp, or from the live tip', () => {
		expect(from(ago(0)).isPortable).toBe(true);
		expect(from(undefined).isPortable).toBe(true);
		expect(from(5).isPortable).toBe(false);
	});

	it('uses the timestamp after a quiet stream moved along', () => {
		const position = from(undefined);
		position.open();
		position.advance(ago(0), 7);
		position.wait();
		passQuietly(position, HOUR);
		position.close();

		expect(position.resumeFrom).toBe((Date.now() - 30 * MINUTE) * 1_000);
	});
});

describe('receive()', () => {
	it.each([
		{ name: 'the event that was asked for', seqs: [7, 8], expected: ['duplicate', 'new'] },
		{ name: 'the next event', seqs: [9, 8], expected: ['new', 'new'] },
		{ name: 'an earlier event', seqs: [3, 4], expected: ['reset', 'duplicate'] },
	])('tells $name after reconnecting', ({ seqs, expected }) => {
		const position = new Position(undefined, { idleTimeout: 0, isForeign: false });
		position.advance(ago(0), 7);
		position.open();

		expect(seqs.map((seq) => position.receive(seq))).toEqual(expected);
	});
});
