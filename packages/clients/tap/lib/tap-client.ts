import { type DidDocument, defs as identityDefs } from '@atcute/identity';
import { type Did, type Handle, type Tid, isDid, isTid } from '@atcute/lexicons/syntax';

import * as v from 'valibot';

import { formatAuthHeader } from './auth.ts';
import type { CollectionFilter, EventFor } from './collections.ts';
import {
	type Channel,
	type ConsumeBatchesOptions,
	type ConsumeOptions,
	type Consumer,
	type FailureHandler,
	startConsumer,
} from './consumer.ts';
import { TapError, readErrorMessage } from './errors.ts';
import type { TapEvent } from './events.ts';
import { integer, optionalHandle } from './messages.ts';

/** number of DIDs to send at once, Tap fails at around 3,600 when using SQLite */
const MAX_DIDS = 500;

/** options for constructing a Tap client */
export interface TapClientOptions {
	/** service URL */
	service: string | URL;
	/** admin password */
	adminPassword?: string;
	/** custom fetch function */
	fetch?: typeof globalThis.fetch;
}

/** options for a request */
export interface RequestOptions {
	/** abort signal */
	signal?: AbortSignal;
}

/** sync state of a repository */
export type RepoState =
	/** waiting for its backfill */
	| 'pending'
	/** being backfilled or resynced */
	| 'resyncing'
	/** synced, its events can still be queued */
	| 'active'
	/** waiting for a resync */
	| 'desynchronized'
	/** failed to sync, retried later */
	| 'error'
	// oxlint-disable-next-line typescript/ban-types -- keeps completions for the known ones
	| (string & {});

/** tracked repository */
export interface RepoInfo {
	/** DID of the repository */
	did: Did;
	/** account handle, omitted if not resolved yet */
	handle?: Handle;
	/** sync state */
	state: RepoState;
	/** last synced revision, omitted before the first sync */
	rev?: Tid;
	/** number of tracked records */
	records: number;
	/** reason that the last sync failed */
	error?: string;
	/** number of failed syncs */
	retries: number;
}

/** upstream cursors */
export interface Cursors {
	/** firehose sequence number */
	firehose?: number;
	/** cursor for discovering repositories */
	listRepos?: string;
}

const repoInfoSchema = v.object({
	did: identityDefs.didString,
	handle: optionalHandle,
	state: v.string(),
	rev: v.string(),
	records: integer,
	error: v.optional(v.string()),
	retries: v.optional(integer, 0),
});

const healthSchema = v.object({ status: v.literal('ok') });

const cursorsSchema = v.object({
	firehose: v.optional(integer),
	list_repos: v.optional(v.string()),
});

/** client for a Tap service */
export class TapClient {
	#service: URL;
	#headers: Record<string, string>;
	#fetch: typeof globalThis.fetch;

	/**
	 * creates a Tap client
	 *
	 * @param options client options
	 * @throws {TypeError} if the service URL is invalid
	 */
	constructor({ adminPassword, fetch = globalThis.fetch, service }: TapClientOptions) {
		const url = new URL(service);

		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			throw new TypeError(`expected service to be an http url; actual=${url.protocol}`);
		}

		// otherwise the last segment is replaced when resolving
		if (!url.pathname.endsWith('/')) {
			url.pathname += '/';
		}

		this.#service = url;
		this.#headers = adminPassword ? { authorization: formatAuthHeader(adminPassword) } : {};
		this.#fetch = fetch;
	}

	// #region events

	/**
	 * consumes events, reconnecting as needed. events are split between all consumers of the service
	 *
	 * @param options consumer options
	 * @returns running consumer
	 * @throws {RangeError} if `concurrency` isn't a positive integer, or there are no collections
	 * @throws {TypeError} if a collection is invalid
	 */
	consume<const TFilter extends CollectionFilter = string>(options: ConsumeOptions<TFilter>): Consumer {
		const { concurrency = 16, handle, onError, ...rest } = options;

		return startConsumer(this.#channel, {
			...rest,
			concurrency,
			maxBatchSize: 1,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- events are checked against the filters
			handle: (events) => handle(events[0] as EventFor<TFilter>),
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same as above
			onError: onError as FailureHandler | undefined,
		});
	}

	/**
	 * consumes events in batches, which can be from different repositories
	 *
	 * @param options consumer options
	 * @returns running consumer
	 * @throws {RangeError} if `concurrency` or `maxSize` isn't a positive integer, or there are no collections
	 * @throws {TypeError} if a collection is invalid
	 */
	consumeBatches<const TFilter extends CollectionFilter = string>(
		options: ConsumeBatchesOptions<TFilter>,
	): Consumer {
		const { concurrency = 1, handle, maxSize, onError, ...rest } = options;

		return startConsumer(this.#channel, {
			...rest,
			concurrency,
			maxBatchSize: maxSize,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- events are checked against the filters
			handle: handle as (events: TapEvent[]) => unknown,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same as above
			onError: onError as FailureHandler | undefined,
		});
	}

	// #endregion

	// #region repositories

	/**
	 * tracks and backfills repositories
	 *
	 * @param dids DIDs of the repositories
	 * @param options request options
	 * @throws {TypeError} if a DID is invalid
	 * @throws {TapError} if a request fails, which can leave some repositories untracked
	 */
	async addRepos(dids: readonly Did[], options?: RequestOptions): Promise<void> {
		await this.#postDids('repos/add', dids, options);
	}

	/**
	 * stops tracking repositories, queued events are still sent
	 *
	 * @param dids DIDs of the repositories
	 * @param options request options
	 * @throws {TypeError} if a DID is invalid
	 * @throws {TapError} if a request fails, which can leave some repositories tracked
	 */
	async removeRepos(dids: readonly Did[], options?: RequestOptions): Promise<void> {
		await this.#postDids('repos/remove', dids, options);
	}

	/**
	 * gets information about a repository
	 *
	 * @param did DID of the repository
	 * @param options request options
	 * @returns repository information, or `null` if untracked
	 * @throws {TypeError} if the DID is invalid
	 * @throws {TapError} if the request fails
	 */
	async getRepoInfo(did: Did, options?: RequestOptions): Promise<RepoInfo | null> {
		assertDid(did);

		// not encoded, Tap takes it as is
		const info = await nullIfMissing(this.#get(`info/${did}`, repoInfoSchema, options));
		if (info === null) {
			return null;
		}

		return {
			did: info.did,
			...(info.handle !== undefined && { handle: info.handle }),
			state: info.state,
			...(isTid(info.rev) && { rev: info.rev }),
			records: info.records,
			...(info.error && { error: info.error }),
			retries: info.retries,
		};
	}

	/**
	 * resolves a DID through Tap's identity cache
	 *
	 * @param did DID to resolve
	 * @param options request options
	 * @returns DID document, or `null` if not found
	 * @throws {TypeError} if the DID is invalid
	 * @throws {TapError} if the request fails
	 */
	async resolveDid(did: Did, options?: RequestOptions): Promise<DidDocument | null> {
		assertDid(did);

		return await nullIfMissing(this.#get(`resolve/${did}`, identityDefs.didDocument, options));
	}

	// #endregion

	// #region monitoring

	/**
	 * checks if the service is healthy
	 *
	 * @param options request options
	 * @throws {TapError} if the service is unhealthy, or the password is wrong
	 */
	async checkHealth(options?: RequestOptions): Promise<void> {
		await this.#get('health', healthSchema, options);
	}

	/**
	 * gets the number of tracked repositories
	 *
	 * @param options request options
	 * @returns number of repositories
	 * @throws {TapError} if the request fails
	 */
	async getRepoCount(options?: RequestOptions): Promise<number> {
		return await this.#getCount('stats/repo-count', 'repo_count', options);
	}

	/**
	 * gets the number of tracked records
	 *
	 * @param options request options
	 * @returns number of records
	 * @throws {TapError} if the request fails
	 */
	async getRecordCount(options?: RequestOptions): Promise<number> {
		return await this.#getCount('stats/record-count', 'record_count', options);
	}

	/**
	 * gets the number of unacknowledged events
	 *
	 * @param options request options
	 * @returns number of events
	 * @throws {TapError} if the request fails
	 */
	async getOutboxSize(options?: RequestOptions): Promise<number> {
		return await this.#getCount('stats/outbox-buffer', 'outbox_buffer', options);
	}

	/**
	 * gets the number of commits held back by resyncs
	 *
	 * @param options request options
	 * @returns number of commits
	 * @throws {TapError} if the request fails
	 */
	async getResyncBufferSize(options?: RequestOptions): Promise<number> {
		return await this.#getCount('stats/resync-buffer', 'resync_buffer', options);
	}

	/**
	 * gets the upstream cursors
	 *
	 * @param options request options
	 * @returns cursors
	 * @throws {TapError} if the request fails
	 */
	async getCursors(options?: RequestOptions): Promise<Cursors> {
		const cursors = await this.#get('stats/cursors', cursorsSchema, options);

		return {
			...(cursors.firehose !== undefined && { firehose: cursors.firehose }),
			...(cursors.list_repos && { listRepos: cursors.list_repos }),
		};
	}

	// #endregion

	get #channel(): Channel {
		return { url: new URL('channel', this.#service), headers: this.#headers, fetch: this.#fetch };
	}

	async #postDids(path: string, dids: readonly Did[], options: RequestOptions | undefined): Promise<void> {
		for (const did of dids) {
			// Tap accepts anything, and then keeps trying to sync it
			assertDid(did);
		}

		for (let index = 0; index < dids.length; index += MAX_DIDS) {
			const response = await this.#request(path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ dids: dids.slice(index, index + MAX_DIDS) }),
				signal: options?.signal,
			});

			await response.body?.cancel();
		}
	}

	async #getCount(path: string, key: string, options: RequestOptions | undefined): Promise<number> {
		const counts = await this.#get(path, v.object({ [key]: integer }), options);
		return counts[key]!;
	}

	async #get<TSchema extends v.GenericSchema>(
		path: string,
		schema: TSchema,
		options: RequestOptions | undefined,
	): Promise<v.InferOutput<TSchema>> {
		const response = await this.#request(path, { signal: options?.signal });
		const text = await response.text();

		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch (cause) {
			throw new TapError(response.status, `expected a json response from ${path}`, { cause });
		}

		const result = v.safeParse(schema, json);
		if (!result.success) {
			const issues = v.summarize(result.issues);
			throw new TapError(response.status, `unexpected response from ${path}: ${issues}`);
		}

		return result.output;
	}

	/** @throws {TapError} if the response isn't successful */
	async #request(
		path: string,
		init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> },
	): Promise<Response> {
		// calling it as a method would change `this`, which browsers don't allow
		const fetch = this.#fetch;

		const response = await fetch(new URL(path, this.#service), {
			...init,
			headers: { ...this.#headers, ...init.headers },
		});

		if (!response.ok) {
			throw new TapError(response.status, await readErrorMessage(response));
		}

		return response;
	}
}

const nullIfMissing = async <T>(request: Promise<T>): Promise<T | null> => {
	try {
		return await request;
	} catch (err) {
		if (err instanceof TapError && err.status === 404) {
			return null;
		}

		throw err;
	}
};

const assertDid = (did: Did) => {
	if (!isDid(did)) {
		throw new TypeError(`invalid did: ${String(did)}`);
	}
};
