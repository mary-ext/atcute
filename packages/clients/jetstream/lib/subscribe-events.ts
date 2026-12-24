import type { Did } from '@atcute/lexicons';
import { type MessageOf, type ParamsOf, type SubscribeOptions, subscribe } from '@atcute/xrpc-subscription';

import type { CursorStore } from './cursor.ts';
import { mainSchema as subscribeEventsSchema } from './lexicons/types/network/bsky/jetstream/subscribeEvents.ts';

type SubscribeEventsFrame = MessageOf<typeof subscribeEventsSchema>;
type SubscribeEventsParams = ParamsOf<typeof subscribeEventsSchema>;

export type SubscribeEventsInfo = Extract<
	SubscribeEventsFrame,
	{ $type?: 'network.bsky.jetstream.subscribeEvents#info' }
>;

export type SubscribeEventsMessage = Exclude<SubscribeEventsFrame, SubscribeEventsInfo>;

export interface SubscribeEventsOptions extends Omit<
	SubscribeOptions<typeof subscribeEventsSchema>,
	'headers' | 'params' | 'service' | 'subprotocol'
> {
	/** Jetstream service URL. */
	service: string;

	/** collection NSIDs or `<prefix>.*` patterns for commit events. */
	collections?: string[];
	/** repo DIDs to receive events for. */
	dids?: Did[];
	/** event kinds to receive. */
	kinds?: SubscribeEventsParams['kinds'];

	/** sequence, v1 timestamp cursor, or cursor store to resume from. */
	cursor?: CursorStore | number;
	/**
	 * minimum milliseconds between cursor store writes. `0` saves every event.
	 *
	 * @default 5_000
	 */
	cursorSaveInterval?: number;

	/** maximum uncompressed frame size accepted by the server. */
	maxMessageSizeBytes?: SubscribeEventsParams['maxMessageSizeBytes'];

	/** called for stream advisories. */
	onInfo?: (info: SubscribeEventsInfo) => void;
	/** called when the final cursor save fails while another error is being thrown. */
	onSaveError?: (error: unknown) => void;
}

/**
 * subscribes to the Jetstream v2 live tail.
 *
 * @param options subscription options
 * @returns events in sequence order
 * @throws {SubscriptionError} if the server sends an error frame
 * @throws {ProtocolError} if a frame is malformed
 * @throws the abort reason, or a cursor store error
 */
export const subscribeEvents = async function* (
	options: SubscribeEventsOptions,
): AsyncGenerator<SubscribeEventsMessage, void, void> {
	const {
		collections,
		cursor,
		cursorSaveInterval = 5_000,
		dids,
		kinds,
		maxMessageSizeBytes,
		onInfo,
		onOpen,
		onSaveError,
		...rest
	} = options;

	const store = typeof cursor === 'object' ? cursor : undefined;

	let unsavedSeq: number | undefined;
	let savedAt = -Infinity;
	let hasFailed = false;

	const flush = async (): Promise<void> => {
		const seq = unsavedSeq;
		if (store === undefined || seq === undefined) {
			return;
		}

		unsavedSeq = undefined;

		await store.save(seq);
		savedAt = performance.now();
	};

	let position = typeof cursor === 'object' ? await cursor.load() : cursor;
	/** unset until an event is processed, timestamp cursors can't be compared with sequence numbers */
	let lastSeq: number | undefined;
	let isResuming = true;

	const messages = subscribe(subscribeEventsSchema, {
		...rest,
		params: () => ({ collections, cursor: position, dids, kinds, maxMessageSizeBytes }),
		onOpen: () => {
			isResuming = true;
			onOpen?.();
		},
	});

	try {
		for await (const message of messages) {
			if (message.$type === 'network.bsky.jetstream.subscribeEvents#info') {
				onInfo?.(message);
				continue;
			}

			const { seq } = message;

			// replay includes the requested cursor. anything lower means that the sequence was reset
			const isDuplicate = seq === position || (!isResuming && lastSeq !== undefined && seq < lastSeq);
			isResuming = false;

			if (isDuplicate) {
				continue;
			}

			yield message;

			position = seq;
			lastSeq = seq;
			unsavedSeq = seq;

			if (performance.now() - savedAt >= cursorSaveInterval) {
				await flush();
			}
		}
	} catch (err) {
		hasFailed = true;
		throw err;
	} finally {
		try {
			await flush();
		} catch (err) {
			if (!hasFailed) {
				// oxlint-disable-next-line no-unsafe-finally -- no error is being overridden
				throw err;
			}

			onSaveError?.(err);
		}
	}
};
