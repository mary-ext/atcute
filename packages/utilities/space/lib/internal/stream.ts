/** byte source accepted by space STAR archive readers */
export type SpaceArchiveSource =
	| Uint8Array
	| ReadableStream<Uint8Array>
	| AsyncIterable<Uint8Array>
	| Iterable<Uint8Array>;

export const toReadableStream = (source: SpaceArchiveSource): ReadableStream<Uint8Array> => {
	if (source instanceof ReadableStream) {
		return source;
	}

	if (source instanceof Uint8Array) {
		return new ReadableStream({
			start(controller) {
				controller.enqueue(source);
				controller.close();
			},
		});
	}

	if (Symbol.asyncIterator in source) {
		const iterator = source[Symbol.asyncIterator]();
		return new ReadableStream({
			async pull(controller) {
				const next = await iterator.next();
				if (next.done) {
					controller.close();
				} else {
					controller.enqueue(next.value);
				}
			},
			async cancel() {
				await iterator.return?.();
			},
		});
	}

	const iterator = source[Symbol.iterator]();
	return new ReadableStream({
		pull(controller) {
			const next = iterator.next();
			if (next.done) {
				controller.close();
			} else {
				controller.enqueue(next.value);
			}
		},
		cancel() {
			iterator.return?.();
		},
	});
};
