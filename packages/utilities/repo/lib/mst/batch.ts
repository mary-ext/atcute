import type { CidLink } from '@atcute/cid';

import type { AsyncBlockSource } from '../storage.ts';

interface PendingRead {
	cid: CidLink;
	resolve: (bytes: Uint8Array | null) => void;
	reject: (reason: unknown) => void;
}

// traversals take a few microtasks between receiving one node and asking for the next, and the ones that have
// just been resumed together should end up in the same batch again
const MICROTASK_DELAY = 8;

/**
 * combines reads made around the same time into a single `getMany` call
 *
 * traversals can then be written to follow a single path, and running several of them concurrently still
 * takes only one round trip per tree level.
 *
 * @internal
 */
export class BatchedSource {
	readonly #source: AsyncBlockSource;
	#queue: PendingRead[] = [];

	constructor(source: AsyncBlockSource) {
		this.#source = source;
	}

	/**
	 * retrieves block bytes for a CID
	 *
	 * @param cid block CID
	 * @returns block bytes, or null if not found
	 */
	get(cid: CidLink): Promise<Uint8Array | null> {
		if (this.#source.getMany === undefined) {
			return this.#source.get(cid);
		}

		return new Promise((resolve, reject) => {
			this.#queue.push({ cid, resolve, reject });
			if (this.#queue.length === 1) {
				void this.#flush();
			}
		});
	}

	async #flush(): Promise<void> {
		for (let i = 0; i < MICROTASK_DELAY; i++) {
			await Promise.resolve();
		}

		const queue = this.#queue;
		this.#queue = [];

		try {
			const blocks =
				queue.length === 1
					? [await this.#source.get(queue[0]!.cid)]
					: await this.#source.getMany!(queue.map(({ cid }) => cid));

			for (let i = 0, len = queue.length; i < len; i++) {
				queue[i]!.resolve(blocks[i] ?? null);
			}
		} catch (err) {
			for (let i = 0, len = queue.length; i < len; i++) {
				queue[i]!.reject(err);
			}
		}
	}
}
