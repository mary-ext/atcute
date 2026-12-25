import type { TapEvent } from './events.ts';

/** events to be handled together, in order */
export type Batch = readonly TapEvent[];

interface Entry {
	event: TapEvent;
	/** whether it's handled on its own, as it was part of a failed batch */
	isolated: boolean;
}

interface Repo {
	did: string;
	/** waiting events, sorted by ID */
	queue: Entry[];
	/** where the queue starts, as removing from the front is slow */
	head: number;
	/** batches being handled, by what's in them */
	running: Map<string, Batch>;
}

export interface SchedulerOptions {
	/** maximum number of events in a batch */
	maxBatchSize: number;
	/** called for events that a newer one was already handled for, these only have to be acknowledged */
	onOutdated: (event: TapEvent) => void;
}

/** number of events to remember as handled, at least half of it */
const MAX_HANDLED = 20_000;

/** number of removed events to keep at the front of a queue */
const MAX_REMOVED = 1_024;

/**
 * decides which events can be handled at the same time.
 *
 * Tap only waits for acknowledgements between live events of a repository. backfilled and identity events are
 * sent all at once even if they're about the same thing, and get shuffled when they're redelivered. so
 * changes to a record are handled one at a time, and identity events on their own within their repository.
 */
export class Scheduler {
	readonly #maxBatchSize: number;
	readonly #onOutdated: (event: TapEvent) => void;

	/** events that weren't acknowledged yet */
	readonly #held = new Set<number>();
	readonly #repos = new Map<string, Repo>();

	/** repositories to take events from, in turns */
	readonly #ready = new Set<Repo>();
	#readySize = 0;

	/** last handled ID by subject, split up to forget the older half */
	#handled = new Map<string, number>();
	#handledBefore = new Map<string, number>();

	constructor({ maxBatchSize, onOutdated }: SchedulerOptions) {
		this.#maxBatchSize = maxBatchSize;
		this.#onOutdated = onOutdated;
	}

	/** number of waiting events, apart from those of repositories that are blocked */
	get readySize(): number {
		return this.#readySize;
	}

	/**
	 * adds an event, unless it's already held
	 *
	 * @param event event to add
	 */
	add(event: TapEvent): void {
		if (!this.#held.has(event.id)) {
			this.#held.add(event.id);
			this.#enqueue({ event, isolated: false });
		}
	}

	/**
	 * takes the next events to handle. these block others about the same thing until they're passed to
	 * `finish()` or `split()`
	 *
	 * @returns events, or `undefined` if none can be handled right now
	 */
	take(): Batch | undefined {
		const batch: TapEvent[] = [];
		let isDone = false;

		while (!isDone) {
			const [repo] = this.#ready;
			if (repo === undefined) {
				break;
			}

			// goes to the back of the line if there's more to take
			this.#removeReady(repo);

			const result = this.#takeFrom(repo, batch);
			if (result !== 'blocked') {
				this.#addReady(repo);
			}

			this.#prune(repo);
			isDone = result === 'full' || batch.length === this.#maxBatchSize;
		}

		return batch.length > 0 ? batch : undefined;
	}

	/**
	 * marks events as handled
	 *
	 * @param batch events from `take()`
	 */
	finish(batch: Batch): void {
		for (const event of batch) {
			this.#held.delete(event.id);
			this.#markHandled(event);
		}

		this.#release(batch);
	}

	/**
	 * puts events back, to be taken one at a time
	 *
	 * @param batch events from `take()`
	 */
	split(batch: Batch): void {
		for (const event of batch) {
			this.#enqueue({ event, isolated: true });
		}

		this.#release(batch);
	}

	/** forgets which events were handled, as Tap can reuse IDs after a restart */
	reset(): void {
		this.#handled.clear();
		this.#handledBefore.clear();
	}

	/**
	 * moves events from the queue of a repository into a batch
	 *
	 * @returns why it stopped, `full` if nothing else can be added to the batch
	 */
	#takeFrom(repo: Repo, batch: TapEvent[]): 'blocked' | 'empty' | 'full' {
		while (repo.head < repo.queue.length) {
			const { event, isolated } = repo.queue[repo.head]!;

			if (batch.length === this.#maxBatchSize) {
				return 'full';
			}
			if (hasConflict(repo, event, batch)) {
				return 'blocked';
			}

			if (this.#isOutdated(event)) {
				repo.head++;
				this.#held.delete(event.id);
				this.#onOutdated(event);
				continue;
			}

			if (isolated && batch.length > 0) {
				// needs a batch of its own, this one can go ahead
				return 'full';
			}

			repo.head++;
			repo.running.set(getSubject(event), batch);
			batch.push(event);

			if (isolated) {
				return 'full';
			}
		}

		return 'empty';
	}

	#enqueue(entry: Entry): void {
		const { did } = entry.event;

		let repo = this.#repos.get(did);
		if (repo === undefined) {
			repo = { did, queue: [], head: 0, running: new Map() };
			this.#repos.set(did, repo);
		}

		insertSorted(repo.queue, entry, repo.head);

		if (this.#ready.has(repo)) {
			this.#readySize++;
		} else {
			// might not be blocked by the same thing
			this.#addReady(repo);
		}
	}

	#release(batch: Batch): void {
		for (const event of batch) {
			const repo = this.#repos.get(event.did);
			if (repo === undefined) {
				// was the last one, and had multiple events in the batch
				continue;
			}

			repo.running.delete(getSubject(event));

			if (!this.#ready.has(repo)) {
				this.#addReady(repo);
			}

			this.#prune(repo);
		}
	}

	#addReady(repo: Repo): void {
		const size = repo.queue.length - repo.head;

		if (size > 0) {
			this.#ready.add(repo);
			this.#readySize += size;
		}
	}

	#removeReady(repo: Repo): void {
		this.#ready.delete(repo);
		this.#readySize -= repo.queue.length - repo.head;
	}

	#prune(repo: Repo): void {
		if (repo.head === repo.queue.length) {
			repo.queue = [];
			repo.head = 0;

			if (repo.running.size === 0) {
				this.#repos.delete(repo.did);
			}
		} else if (repo.head >= MAX_REMOVED) {
			repo.queue.splice(0, repo.head);
			repo.head = 0;
		}
	}

	#isOutdated(event: TapEvent): boolean {
		const subject = getSubject(event);
		const handled = this.#handled.get(subject) ?? this.#handledBefore.get(subject);

		// the same event is redelivered if it was acknowledged too late
		return handled !== undefined && handled >= event.id;
	}

	#markHandled(event: TapEvent): void {
		this.#handled.set(getSubject(event), event.id);

		if (this.#handled.size >= MAX_HANDLED / 2) {
			this.#handledBefore = this.#handled;
			this.#handled = new Map();
		}
	}
}

/** redelivered events are shuffled, so large backfills would be slow to insert with a linear search */
const insertSorted = (queue: Entry[], entry: Entry, start: number): void => {
	const { id } = entry.event;

	let low = start;
	let high = queue.length;

	if (high === low || queue[high - 1]!.event.id < id) {
		queue.push(entry);
		return;
	}

	while (low < high) {
		const middle = (low + high) >>> 1;

		if (queue[middle]!.event.id < id) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}

	queue.splice(low, 0, entry);
};

/** @returns what the event is about */
const getSubject = (event: TapEvent): string => {
	return event.kind === 'record' ? event.uri : event.did;
};

const hasConflict = (repo: Repo, event: TapEvent, batch: Batch): boolean => {
	const isConflict = (other: Batch | undefined) => other !== undefined && other !== batch;

	if (event.kind === 'identity') {
		return repo.running.values().some(isConflict);
	}

	return isConflict(repo.running.get(event.uri)) || isConflict(repo.running.get(repo.did));
};
