import type {
	ComAtprotoLabelQueryLabels,
	ComAtprotoLabelSubscribeLabels as SubscribeLabels,
} from '@atcute/atproto';
import { toBytes } from '@atcute/cbor';
import type { Did } from '@atcute/lexicons/syntax';
import { InvalidRequestError, XRPCSubscriptionError } from '@atcute/xrpc-server';

import { SimpleEventEmitter } from '@mary-ext/simple-event-emitter';

import { type LabelSigner, type SignedLabel, createLabel, signLabel } from './label.ts';
import type { LabelRow, LabelSource, UriPatterns } from './source.ts';

/** labels to read at a time for each subscriber */
const PAGE_SIZE = 100;

const CURSOR_RE = /^\d+$/;

/** `#labels` message of `com.atproto.label.subscribeLabels` */
export type LabelMessage = SubscribeLabels.Labels & {
	$type: 'com.atproto.label.subscribeLabels#labels';
};

/** options for constructing a labeler */
export interface LabelerOptions {
	/** DID of the labeler */
	did: Did;
	/** signs labels that have no stored signature, can be omitted if they all do */
	signingKey?: LabelSigner;
	/** where labels are read from */
	source: LabelSource;
}

/** options for subscribing to labels */
export interface SubscribeOptions {
	/** last received sequence number, starts from the live tip if omitted */
	cursor?: number;
	/** signal to end the subscription */
	signal: AbortSignal;
}

/** signs and serves labels for an AT Protocol labeler */
export class Labeler {
	readonly #did: Did;
	readonly #signingKey: LabelSigner | undefined;
	readonly #source: LabelSource;

	readonly #changes = new SimpleEventEmitter<[]>();

	/**
	 * creates a new labeler
	 *
	 * @param options labeler options
	 */
	constructor({ did, signingKey, source }: LabelerOptions) {
		this.#did = did;
		this.#signingKey = signingKey;
		this.#source = source;
	}

	/** wakes up subscribers to check for new labels. call this after writes are committed */
	notify(): void {
		this.#changes.emit();
	}

	/**
	 * handles `com.atproto.label.subscribeLabels`
	 *
	 * @param options subscription options
	 * @returns replayed labels, followed by live ones
	 * @throws {XRPCSubscriptionError} if the cursor is negative or in the future
	 * @throws {Error} if a label has no signature, and there is no signing key
	 */
	async *subscribe({ cursor, signal }: SubscribeOptions): AsyncGenerator<LabelMessage, void, undefined> {
		if (cursor !== undefined && cursor < 0) {
			throw new XRPCSubscriptionError({
				error: 'InvalidRequest',
				message: `cursor can't be negative`,
			});
		}

		let changed = Promise.withResolvers<void>();
		const wake = () => changed.resolve();

		const unsubscribe = this.#changes.subscribe(wake);
		signal.addEventListener('abort', wake, { once: true });

		try {
			const latest = await this.#source.getLatestSeq();
			if (cursor !== undefined && cursor > latest) {
				throw new XRPCSubscriptionError({
					error: 'FutureCursor',
					message: `cursor is ahead of the latest label`,
				});
			}

			let after = cursor ?? latest;

			while (!signal.aborted) {
				// reset before reading, labels can be added while it's ongoing
				changed = Promise.withResolvers();

				const rows = await this.#source.list({ after, limit: PAGE_SIZE });
				const labels = await Promise.all(rows.map((row) => this.#toSigned(row)));

				for (let idx = 0, len = rows.length; idx < len; idx++) {
					if (signal.aborted) {
						return;
					}

					after = rows[idx]!.seq;
					yield {
						$type: 'com.atproto.label.subscribeLabels#labels',
						seq: after,
						labels: [labels[idx]!],
					};
				}

				if (rows.length < PAGE_SIZE) {
					// already resolved if something changed or the signal aborted since the read
					await changed.promise;
				}
			}
		} finally {
			unsubscribe();
			signal.removeEventListener('abort', wake);
		}
	}

	/**
	 * handles `com.atproto.label.queryLabels`
	 *
	 * @param params query parameters
	 * @returns matching labels
	 * @throws {InvalidRequestError} if the cursor or a pattern is invalid
	 * @throws {Error} if a label has no signature, and there is no signing key
	 */
	async query(params: ComAtprotoLabelQueryLabels.$params): Promise<ComAtprotoLabelQueryLabels.$output> {
		const { uriPatterns, sources, limit = 50, cursor = '0' } = params;

		const after = Number(cursor);
		if (!CURSOR_RE.test(cursor) || !Number.isSafeInteger(after)) {
			throw new InvalidRequestError({ message: `invalid cursor` });
		}

		const uris = parseUriPatterns(uriPatterns);

		if (sources !== undefined && sources.length > 0 && !sources.includes(this.#did)) {
			return { labels: [] };
		}

		const rows = await this.#source.list({ after, limit, uris });

		return {
			cursor: rows.length >= limit ? `${rows[rows.length - 1]!.seq}` : undefined,
			labels: await Promise.all(rows.map((row) => this.#toSigned(row))),
		};
	}

	async #toSigned(row: LabelRow): Promise<SignedLabel> {
		if (row.sig) {
			return { ...createLabel(this.#did, row), sig: toBytes(row.sig) };
		}

		if (this.#signingKey === undefined) {
			throw new Error(`label ${row.seq} has no signature, and there is no key to sign it with`);
		}

		return await signLabel(this.#did, row, this.#signingKey);
	}
}

/** @returns parsed patterns, or `undefined` if they match everything */
const parseUriPatterns = (patterns: string[]): UriPatterns | undefined => {
	const exact: string[] = [];
	const prefixes: string[] = [];

	for (const pattern of patterns) {
		const wildcard = pattern.indexOf('*');

		if (wildcard === -1) {
			exact.push(pattern);
		} else if (wildcard === pattern.length - 1) {
			prefixes.push(pattern.slice(0, -1));
		} else {
			throw new InvalidRequestError({ message: `wildcards are only allowed at the end of a pattern` });
		}
	}

	return prefixes.includes('') ? undefined : { exact, prefixes };
};
