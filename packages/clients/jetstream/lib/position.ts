const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** cursors from here on are timestamps in microseconds, anything lower is a sequence number */
const MIN_TIMESTAMP = 1e15;

/** how far back servers can replay */
const RETENTION = 36 * HOUR;

/** allowance for clock differences between servers, up to 5 seconds in practice */
const CLOCK_SKEW = 10 * SECOND;

const MIN_IDLE_TIMEOUT = 5 * MINUTE;

/** time to wait for events before a stream counts as quiet */
const MIN_QUIET = MINUTE;
/** how far to stay behind on quiet streams, spans several connections in case one was dead */
const MIN_QUIET_LAG = 30 * MINUTE;

/** how much faster than real time servers can replay, around 2000 in practice */
const REPLAY_SPEED = 120;

const isTimestamp = (cursor: number | undefined): cursor is number => {
	return cursor !== undefined && cursor >= MIN_TIMESTAMP;
};

/**
 * converts a datetime to a timestamp cursor
 *
 * @param datetime datetime
 * @returns timestamp in microseconds
 */
export const toTimestamp = (datetime: string): number => {
	// `Date` is limited to milliseconds
	const fraction = /\.(\d+)/.exec(datetime);
	if (fraction === null) {
		return Date.parse(datetime) * 1_000;
	}

	const seconds = Date.parse(datetime.replace(fraction[0], ''));
	return seconds * 1_000 + Number(fraction[1]!.slice(0, 6).padEnd(6, '0'));
};

/** estimates how long it takes a server to replay past events, in milliseconds */
const getReplayTime = (cursor: number | undefined): number => {
	if (cursor === undefined) {
		return 0;
	}

	const age = isTimestamp(cursor) ? Date.now() - cursor / 1_000 : RETENTION;
	return Math.min(Math.max(age, 0), RETENTION) / REPLAY_SPEED;
};

/** options for constructing a position */
export interface PositionOptions {
	/** idle timeout in milliseconds, depends on the cursor if omitted */
	idleTimeout?: number;
	/** whether the cursor might be from another server */
	isForeign: boolean;
}

/** tracks where to resume from */
export class Position {
	#idleTimeout: number | undefined;

	#cursor: number | undefined;
	/** sequence number of the cursor, unset if the current server doesn't have it */
	#seq: number | undefined;
	#isForeign: boolean;

	#connection: { openedAt: number; replayTime: number; received: boolean } | undefined;
	#waitingSince: number | undefined;

	/**
	 * creates a new position
	 *
	 * @param cursor initial cursor
	 * @param options position options
	 */
	constructor(cursor: number | undefined, { idleTimeout, isForeign }: PositionOptions) {
		this.#cursor = cursor;
		this.#idleTimeout = idleTimeout;
		this.#isForeign = isForeign;
	}

	/** cursor of the last processed event */
	get cursor(): number | undefined {
		this.#skipQuiet();
		return this.#cursor;
	}

	/** cursor to send to the server */
	get resumeFrom(): number | undefined {
		if (this.#seq !== undefined) {
			return this.#seq;
		}

		return this.#isForeign && isTimestamp(this.#cursor) ? this.#cursor - CLOCK_SKEW * 1_000 : this.#cursor;
	}

	/** time to wait for an event before the connection is considered dead, in milliseconds */
	get idleTimeout(): number {
		return this.#idleTimeout ?? Math.max(MIN_IDLE_TIMEOUT, getReplayTime(this.#cursor) + MINUTE);
	}

	/** whether other servers can resume from the cursor */
	get isPortable(): boolean {
		return this.#cursor === undefined || isTimestamp(this.#cursor);
	}

	/** marks the connection as open */
	open(): void {
		const now = Date.now();
		this.#connection = { openedAt: now, replayTime: getReplayTime(this.#cursor), received: false };

		// otherwise, a disconnect before the first event would skip to a later live tip
		this.#cursor ??= (now - CLOCK_SKEW) * 1_000;
	}

	/** marks the connection as closed */
	close(): void {
		this.#skipQuiet();
		this.#connection = undefined;
	}

	/** switches from sequence numbers to timestamps, for when the server doesn't have them */
	leaveServer(): void {
		this.#seq = undefined;
		this.#isForeign = true;
	}

	/** marks the consumer as waiting for an event */
	wait(): void {
		this.#waitingSince = Date.now();
	}

	/**
	 * marks an event as received
	 *
	 * @param seq sequence number of the event
	 * @returns `reset` if the server resumed from before the cursor
	 */
	receive(seq: number): 'duplicate' | 'new' | 'reset' {
		this.#waitingSince = undefined;

		const isFirst = this.#connection?.received === false;
		if (isFirst) {
			this.#connection!.received = true;
		}

		if (this.#seq === undefined || seq > this.#seq) {
			return 'new';
		}

		// replay includes the requested cursor
		return isFirst && seq < this.#seq ? 'reset' : 'duplicate';
	}

	/**
	 * marks an event as processed
	 *
	 * @param cursor cursor of the event
	 * @param seq sequence number of the event
	 */
	advance(cursor: number, seq: number): void {
		this.#cursor = cursor;
		this.#seq = seq;
		this.#isForeign = false;
	}

	/**
	 * moves the cursor along if there haven't been any events, so that it doesn't expire. servers don't say
	 * when they've caught up, so wait for as long as that could take.
	 */
	#skipQuiet(): void {
		if (this.#cursor === undefined || this.#connection === undefined || this.#waitingSince === undefined) {
			return;
		}

		const now = Date.now();
		const { openedAt, replayTime } = this.#connection;

		const idleTime = now - Math.max(openedAt, this.#waitingSince);

		if (idleTime < MIN_QUIET || now - openedAt < replayTime) {
			return;
		}
		if (idleTime > this.idleTimeout + MINUTE) {
			// should've been replaced by now, the system was likely suspended
			return;
		}

		const lag = Math.max(MIN_QUIET_LAG, this.idleTimeout * 2);
		const time = isTimestamp(this.#cursor) ? this.#cursor / 1_000 : now - RETENTION;

		if (now - time >= lag * 2) {
			this.#cursor = (now - lag) * 1_000;
			this.#seq = undefined;
		}
	}
}
