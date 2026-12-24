import type { Did, ResourceUri } from '@atcute/lexicons/syntax';
import { ValidationError, parse } from '@atcute/lexicons/validations';
import {
	ConnectionError,
	type MessageOf,
	type SubscribeOptions,
	type Subscription,
	SubscriptionError,
	subscribe,
} from '@atcute/xrpc-subscription';

import type { EventKind, JetstreamEvent, PutCommitEvent, StreamInfo } from './events.ts';
import { type CollectionFilter, type EventFor, parseCollections, parseDids } from './filters.ts';
import { mainSchema } from './lexicons/types/network/bsky/jetstream/subscribeEvents.ts';
import { Position, toTimestamp } from './position.ts';
import { getRejection } from './rejection.ts';

type WireEvent = Exclude<MessageOf<mainSchema>, StreamInfo>;

/** options for subscribing to events */
export interface SubscribeEventsOptions<
	TFilter extends CollectionFilter = CollectionFilter,
	TKind extends EventKind = EventKind,
> extends Pick<
	SubscribeOptions<mainSchema>,
	'WebSocket' | 'backoff' | 'connectTimeout' | 'maxBufferedBytes' | 'onInterrupt' | 'onOpen' | 'signal'
> {
	/** service URL, or multiple to switch between when one is unreachable */
	service: string | readonly string[];

	/** collections to receive commits for, defaults to all. other kinds of events are unaffected */
	collections?: readonly TFilter[];
	/** repositories to receive events for, defaults to all. pauses until the next update if empty */
	dids?: readonly Did[];
	/** kinds of events to receive, defaults to all */
	kinds?: readonly TKind[];
	/** maximum event size in bytes, larger ones are skipped by the server */
	maxMessageSizeBytes?: number;

	/** last processed cursor or a timestamp in microseconds, starts from the live tip if omitted */
	cursor?: number;

	/**
	 * maximum time to wait for an event in milliseconds, before the connection is considered dead
	 *
	 * @default 300_000, longer while there are many events to replay
	 */
	idleTimeout?: number;

	/**
	 * decides whether to reconnect after an interruption, return `undefined` for the default behavior.
	 *
	 * by default, reconnects after connection errors, `ConsumerTooSlow`, and `InternalError`. `CursorTooOld` is
	 * only thrown if the cursor isn't a timestamp.
	 */
	recover?: SubscribeOptions<mainSchema>['recover'];

	/** called for stream advisories, e.g. `OutdatedCursor` if events were skipped */
	onInfo?: (info: StreamInfo) => void;
	/** called when an event fails validation and is skipped */
	onInvalidMessage?: (error: Error, message: unknown) => void;
	/** called when a record fails validation and is skipped */
	onInvalidRecord?: (error: ValidationError, event: PutCommitEvent) => void;
}

/** options for updating a subscription */
export interface UpdateOptions {
	/** repositories to receive events for, `undefined` for all */
	dids: readonly Did[] | undefined;
}

/** Jetstream subscription, can only be iterated on once */
export interface EventSubscription<TEvent = JetstreamEvent> extends Omit<
	Subscription<TEvent>,
	'reconnect' | typeof Symbol.asyncIterator
> {
	/** last processed cursor, also moves while there are no events */
	readonly cursor: number | undefined;

	/**
	 * changes filters, reconnecting from the last processed event
	 *
	 * @param options update options
	 * @throws {RangeError} if there are too many DIDs
	 * @throws {TypeError} if a DID is invalid
	 */
	update(options: UpdateOptions): void;

	[Symbol.asyncIterator](): EventSubscription<TEvent>;
}

/**
 * subscribes to Jetstream events
 *
 * events are considered processed once the next one is requested, which is where reconnections resume from.
 * iteration throws:
 *
 * - `ConnectionError` if `recover` declines to reconnect
 * - `SubscriptionError` if the server rejects the request
 * - `ProtocolError` if a frame is malformed
 * - the abort reason
 *
 * @param options subscription options
 * @returns events in the order they were sent
 * @throws {RangeError} if a filter is empty or has too many values
 * @throws {TypeError} if a filter or service URL is invalid
 */
export const subscribeEvents = <
	const TFilter extends CollectionFilter = string,
	const TKind extends EventKind = EventKind,
>(
	options: SubscribeEventsOptions<TFilter, TKind>,
): EventSubscription<EventFor<TFilter, TKind>> => {
	const {
		collections: collectionFilters,
		cursor: initialCursor,
		dids: initialDids,
		idleTimeout,
		kinds: requestedKinds,
		maxMessageSizeBytes,
		onInfo,
		onInvalidMessage,
		onInvalidRecord,
		onOpen,
		recover,
		service,
		...socketOptions
	} = options;

	const services = typeof service === 'string' ? [service] : [...service];
	let serviceIndex = 0;

	if (services.length === 0) {
		throw new RangeError(`expected at least one service`);
	}
	for (const url of services) {
		if (!URL.canParse(url)) {
			throw new TypeError(`invalid service url: ${url}`);
		}
	}

	const collections = parseCollections(collectionFilters);
	const kinds = parseKinds(requestedKinds);
	const wireKinds = requestedKinds && getWireKinds(kinds);
	let dids = parseDids(initialDids);

	if (collectionFilters !== undefined && !kinds.has('commit')) {
		throw new TypeError(`expected kinds to include commit when filtering by collection`);
	}

	const position = new Position(initialCursor, {
		idleTimeout,
		isForeign: services.length > 1,
	});

	/** ongoing resync */
	let resync: { did: Did; startedAt: string } | undefined;

	const messages = subscribe(mainSchema, {
		...socketOptions,
		idleTimeout: () => position.idleTimeout,
		onInvalidMessage,
		service: () => services[serviceIndex]!,
		params: () => {
			if (dids?.size === 0) {
				// would match everything, wait for `update()` to reconnect instead
				return new Promise<never>(() => {});
			}

			return {
				collections: collections.wire,
				cursor: position.resumeFrom,
				dids: dids && [...dids],
				kinds: wireKinds,
				maxMessageSizeBytes,
			};
		},
		onOpen: () => {
			position.open();
			onOpen?.();
		},
		mapError: async (error, { connected, signal, url }) => {
			const isRejection = error instanceof ConnectionError && error.reason !== 'timeout' && !connected;

			return isRejection && url !== undefined ? ((await getRejection(url, signal)) ?? error) : error;
		},
		recover: async (error, info) => {
			position.close();

			const isExpired = error instanceof SubscriptionError && error.error === 'CursorTooOld';
			const canResume = isTransient(error) || (isExpired && position.isPortable);

			const decision = await recover?.(error, info);

			if (info.signal.aborted) {
				// already replaced, leave the position to the new connection
				return false;
			}
			if (!(decision ?? canResume)) {
				return false;
			}

			if (position.isPortable) {
				if (isExpired) {
					position.leaveServer();
				} else if (services.length > 1 && error instanceof ConnectionError && !info.connected) {
					position.leaveServer();
					serviceIndex = (serviceIndex + 1) % services.length;
				}
			}

			return true;
		},
	});

	/** @returns the event, `undefined` if it doesn't match the filters or is invalid */
	const toEvent = (message: WireEvent, cursor: number): JetstreamEvent | undefined => {
		const { did, seq, time, witnessedAt } = message;

		if (dids?.has(did) === false) {
			return;
		}

		const base = { did, cursor, seq, time, witnessedAt };

		switch (message.$type) {
			case 'network.bsky.jetstream.subscribeEvents#account': {
				return kinds.has('account') ? { kind: 'account', ...base, account: message.account } : undefined;
			}
			case 'network.bsky.jetstream.subscribeEvents#identity': {
				return kinds.has('identity') ? { kind: 'identity', ...base, identity: message.identity } : undefined;
			}
			case 'network.bsky.jetstream.subscribeEvents#sync': {
				resync = { did, startedAt: witnessedAt ?? time };

				return kinds.has('sync') ? { kind: 'sync', ...base, sync: message.sync } : undefined;
			}
			case 'network.bsky.jetstream.subscribeEvents#commit': {
				const { cid, collection, operation, record, rev, rkey } = message;

				if (!kinds.has('commit') || !collections.has(collection)) {
					return;
				}
				if (!isKnownOperation(operation)) {
					return;
				}

				const uri: ResourceUri = `at://${did}/${collection}/${rkey}`;

				if (operation === 'delete') {
					return { kind: 'commit', operation, ...base, collection, rkey, uri, rev };
				}

				if (cid === undefined || record === undefined) {
					onInvalidMessage?.(new TypeError(`expected a cid and record; operation=${operation}`), message);
					return;
				}

				// these are sent as `create`, but share their timestamp with the sync event
				const isResync =
					operation === 'create' && resync?.did === did && resync.startedAt === (witnessedAt ?? time);

				const event: PutCommitEvent = {
					kind: 'commit',
					operation: isResync ? 'resync' : operation,
					...base,
					collection,
					rkey,
					uri,
					rev,
					cid,
					record,
				};

				const schema = collections.schemas.get(collection);

				if (schema !== undefined) {
					try {
						event.record = parse(schema, record);
					} catch (err) {
						if (!(err instanceof ValidationError)) {
							throw err;
						}

						onInvalidRecord?.(err, event);
						return;
					}
				}

				return event;
			}
		}
	};

	const iterate = async function* (): AsyncGenerator<JetstreamEvent, void, void> {
		try {
			while (true) {
				position.wait();
				const result = await messages.next();

				if (result.done) {
					return;
				}

				const message = result.value;

				if (message.$type === 'network.bsky.jetstream.subscribeEvents#info') {
					onInfo?.(message);
					continue;
				}

				const { seq, witnessedAt } = message;

				switch (position.receive(seq)) {
					case 'duplicate': {
						continue;
					}
					case 'reset': {
						if (position.isPortable) {
							position.leaveServer();
							position.close();
							messages.reconnect();
							continue;
						}
					}
				}

				const cursor = witnessedAt !== undefined ? toTimestamp(witnessedAt) : seq;

				const event = toEvent(message, cursor);
				if (event !== undefined) {
					yield event;
				}

				position.advance(cursor, seq);
			}
		} finally {
			// callbacks can throw, which doesn't end `messages`
			await messages.close();
		}
	};

	const events = iterate();

	const subscription: EventSubscription = {
		get cursor() {
			return position.cursor;
		},
		next() {
			return events.next();
		},
		async return() {
			await subscription.close();
			return { done: true, value: undefined };
		},
		update(updateOptions) {
			dids = parseDids(updateOptions.dids);

			position.close();
			messages.reconnect();
		},
		async close() {
			await messages.close();
			await events.return();
		},
		async [Symbol.asyncDispose]() {
			await subscription.close();
		},
		[Symbol.asyncIterator]() {
			return subscription;
		},
	};

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- events are checked against the filters
	return subscription as EventSubscription<EventFor<TFilter, TKind>>;
};

const parseKinds = (kinds: readonly EventKind[] | undefined): Set<EventKind> => {
	if (kinds?.length === 0) {
		throw new RangeError(`expected at least one kind, omit the option to receive all of them`);
	}

	return new Set(kinds ?? ['account', 'commit', 'identity', 'sync']);
};

/** sync events are needed for detecting resyncs */
const getWireKinds = (kinds: Set<EventKind>): EventKind[] => {
	return kinds.has('commit') ? [...new Set<EventKind>([...kinds, 'sync'])] : [...kinds];
};

const isKnownOperation = (operation: string): operation is 'create' | 'delete' | 'update' => {
	return operation === 'create' || operation === 'delete' || operation === 'update';
};

/** whether reconnecting is likely to help */
const isTransient = (error: unknown): boolean => {
	return (
		error instanceof ConnectionError ||
		(error instanceof SubscriptionError &&
			(error.error === 'ConsumerTooSlow' || error.error === 'InternalError'))
	);
};
