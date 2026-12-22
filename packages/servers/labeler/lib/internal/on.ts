import type { SimpleEventEmitter } from '@mary-ext/simple-event-emitter';

import { AsyncBuffer } from './async-buffer.ts';

export interface OnOptions {
	maxSize: number;
	signal?: AbortSignal;
}

export const on = <T>(
	emitter: SimpleEventEmitter<[value: T]>,
	options: OnOptions,
): AsyncIterableIterator<T> => {
	const { maxSize, signal } = options;

	signal?.throwIfAborted();

	const buffer = new AsyncBuffer<T>(maxSize);
	const unsubscribe = emitter.subscribe((value: T) => {
		buffer.push(value);
	});

	const cleanup = () => {
		unsubscribe();
		buffer.close();
		signal?.removeEventListener('abort', cleanup);
	};

	signal?.addEventListener('abort', cleanup, { once: true });

	const events = (async function* () {
		try {
			yield* buffer.events();
		} finally {
			cleanup();
		}
	})();

	return {
		next: () => events.next(),
		return: () => {
			// a generator that hasn't started yet skips its `finally` block
			cleanup();
			return events.return(undefined);
		},
		[Symbol.asyncIterator]() {
			return this;
		},
	};
};
