import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import type { AsyncBlockSource, BlockMap, SyncBlockSource } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';

import { deserializeMstNode } from './node.ts';

// blocks are content-addressed, so a chain of handles can share a single append-only map: a block added by a
// later handle is either never looked up by an earlier one, or is the same block
interface Overlay {
	readonly blocks: CidMap<Uint8Array>;
	/** size past which superseded blocks are dropped */
	readonly limit: number;
	/** `blocks.size` as of this handle, smaller than the current one if another handle was derived from it */
	readonly size: number;
}

interface LiveFrame {
	raw: Uint8Array;
	below: LiveFrame | null;
}

const SLACK = 256;

const extendOverlay = (parent: Overlay | null, added: BlockMap, root: CidLink): Overlay => {
	// `root` reaches everything in `added`, so even with all of `parent` copied over, at most half is garbage
	if (parent === null || parent.blocks.size <= added.size) {
		const blocks = new CidMap<Uint8Array>();
		if (parent !== null) {
			for (const [raw, bytes] of parent.blocks.rawEntries()) {
				blocks.set(raw, bytes);
			}
		}
		for (const [raw, bytes] of added._rawEntries()) {
			blocks.set(raw, bytes);
		}

		return { blocks, limit: blocks.size * 2 + SLACK, size: blocks.size };
	}

	if (parent.blocks.size === parent.size && parent.size + added.size <= parent.limit) {
		const blocks = parent.blocks;
		for (const [raw, bytes] of added._rawEntries()) {
			blocks.set(raw, bytes);
		}

		return { blocks, limit: parent.limit, size: blocks.size };
	}

	// start over with only what `root` reaches, either because the map is mostly garbage by now (the limit
	// doubles with the live size, so this is amortized O(1) per block), or because `parent` already has another
	// handle derived from it, and siblings shouldn't pile up in the same map
	const live = new CidMap<Uint8Array>();
	let top: LiveFrame | null = { raw: CID.toLinkBytes(root), below: null };

	while (top !== null) {
		const raw: Uint8Array = top.raw;
		top = top.below;

		const bytes = added._getRaw(raw) ?? parent.blocks.get(raw);
		if (bytes === undefined) {
			continue;
		}

		live.set(raw, bytes);

		const subtrees = deserializeMstNode(bytes, false).subtrees;
		for (let i = 0, len = subtrees.length; i < len; i++) {
			const sub = subtrees[i]!;
			if (sub !== null) {
				top = { raw: CID.toLinkBytes(sub), below: top };
			}
		}
	}

	return { blocks: live, limit: live.size * 2 + SLACK, size: live.size };
};

/**
 * read-only {@link SyncBlockSource} with unpersisted blocks layered on top
 *
 * @internal
 */
export class OverlaySyncSource implements SyncBlockSource {
	readonly #base: SyncBlockSource;
	readonly #overlay: Overlay;

	private constructor(base: SyncBlockSource, overlay: Overlay) {
		this.#base = base;
		this.#overlay = overlay;
	}

	/**
	 * layers blocks on top of a source without affecting existing handles to it
	 *
	 * @param parent source to extend, flattened if it's already an overlay
	 * @param added MST node blocks to add
	 * @param root MST root the returned source is going to be read from
	 * @returns extended source
	 */
	static extend(parent: SyncBlockSource, added: BlockMap, root: CidLink): OverlaySyncSource {
		if (parent instanceof OverlaySyncSource) {
			return new OverlaySyncSource(parent.#base, extendOverlay(parent.#overlay, added, root));
		}

		return new OverlaySyncSource(parent, extendOverlay(null, added, root));
	}

	get(cid: CidLink): Uint8Array | null {
		return this.#overlay.blocks.get(CID.toLinkBytes(cid)) ?? this.#base.get(cid);
	}
}

/**
 * read-only {@link AsyncBlockSource} with unpersisted blocks layered on top
 *
 * @internal
 */
export class OverlayAsyncSource implements AsyncBlockSource {
	readonly #base: AsyncBlockSource;
	readonly #overlay: Overlay;

	/** only present if the base source has it, as batching would otherwise make reads wait for the slowest one */
	readonly getMany: AsyncBlockSource['getMany'];

	private constructor(base: AsyncBlockSource, overlay: Overlay) {
		this.#base = base;
		this.#overlay = overlay;
		this.getMany = base.getMany !== undefined ? (cids) => this.#getMany(cids) : undefined;
	}

	/**
	 * layers blocks on top of a source without affecting existing handles to it
	 *
	 * @param parent source to extend, flattened if it's already an overlay
	 * @param added MST node blocks to add
	 * @param root MST root the returned source is going to be read from
	 * @returns extended source
	 */
	static extend(parent: AsyncBlockSource, added: BlockMap, root: CidLink): OverlayAsyncSource {
		if (parent instanceof OverlayAsyncSource) {
			return new OverlayAsyncSource(parent.#base, extendOverlay(parent.#overlay, added, root));
		}

		return new OverlayAsyncSource(parent, extendOverlay(null, added, root));
	}

	async get(cid: CidLink): Promise<Uint8Array | null> {
		return this.#overlay.blocks.get(CID.toLinkBytes(cid)) ?? (await this.#base.get(cid));
	}

	async #getMany(cids: readonly CidLink[]): Promise<(Uint8Array | null)[]> {
		const results = cids.map((cid) => this.#overlay.blocks.get(CID.toLinkBytes(cid)) ?? null);
		const missing = cids.filter((_, i) => results[i] === null);

		if (missing.length > 0) {
			const fetched = await this.#base.getMany!(missing);

			let next = 0;
			for (let i = 0, len = results.length; i < len; i++) {
				results[i] ??= fetched[next++] ?? null;
			}
		}

		return results;
	}
}
