import { type DidDocument, defs as identityDefs } from '@atcute/identity';
import {
	FetchResponseError,
	type ParsedJsonResponse,
	parseResponseAsJson,
	parseResponseAsJsonLines,
	pipe,
	readResponseAsText,
	validateJsonWith,
} from '@atcute/util-fetch';

import * as v from 'valibot';

import { InvalidResponseError, PlcError } from './errors.ts';
import * as defs from './typedefs.ts';
import type * as t from './types.ts';

const MAX_RESPONSE_SIZE = 64 * 1024;
// there's no limit to how many operations an identity can have
const MAX_LOG_RESPONSE_SIZE = 8 * 1024 * 1024;
const MAX_EXPORT_RESPONSE_SIZE = 16 * 1024 * 1024;

const readErrorResponse = readResponseAsText(MAX_RESPONSE_SIZE);

// #region errors

export interface PlcErrorBody {
	message: string;
}

/** thrown when the directory returns a non-ok response */
export class PlcClientError extends PlcError {
	override name = 'PlcClientError';
	/** response status */
	readonly status: number;
	/** response headers */
	readonly headers: Headers;
	/** response body, or null if it's not something the directory returns */
	readonly body: PlcErrorBody | null;

	/**
	 * creates a client error
	 *
	 * @param response failed response
	 * @param body parsed response body
	 */
	constructor(response: Response, body: PlcErrorBody | null) {
		super(body?.message ?? `got http ${response.status}`);
		this.status = response.status;
		this.headers = response.headers;
		this.body = body;
	}
}

/**
 * thrown when an operation is refused because it doesn't follow the latest operation of the identity. read
 * the identity again and build a new operation from it
 */
export class PlcConflictError extends PlcClientError {
	override name = 'PlcConflictError';
}

const createClientError = async (response: Response): Promise<PlcClientError> => {
	let body: PlcErrorBody | null = null;

	try {
		const { text } = await readErrorResponse(response);
		const json = JSON.parse(text);

		if (typeof json.message === 'string') {
			body = { message: json.message };
		}
	} catch {
		// failed to parse response body, use default message
	}

	switch (response.status) {
		// 409 is from losing a race against another operation, 412 is from `if-match`
		case 409:
		case 412: {
			return new PlcConflictError(response, body);
		}
		default: {
			return new PlcClientError(response, body);
		}
	}
};

// #endregion

export interface PlcClientOptions {
	/**
	 * directory URL
	 *
	 * @default 'https://plc.directory'
	 */
	serviceUrl?: string;
	/** headers to send with every request */
	headers?: HeadersInit;
	/** custom fetch function */
	fetch?: typeof globalThis.fetch;
}

export interface PlcRequestOptions {
	signal?: AbortSignal;
	/** headers to send, on top of the ones set on the client */
	headers?: HeadersInit;
}

export interface SubmitOperationOptions extends PlcRequestOptions {
	/**
	 * CID of what's expected to be the latest operation of the identity, or `*` for any. the directory refuses
	 * the operation if it's something else. ignored for genesis operations.
	 *
	 * disputes have to set this, to the last operation being undone.
	 *
	 * @default operation.prev
	 */
	ifMatch?: string;
}

export interface ExportOptions extends PlcRequestOptions {
	/** return entries after this sequence number, 0 starts from the beginning */
	after: number;
	/** number of entries to return, up to 1000 */
	count?: number;
}

/** client for a did:plc directory */
export class PlcClient {
	readonly serviceUrl: string;
	#headers: HeadersInit | undefined;
	#fetch: typeof globalThis.fetch;

	/**
	 * creates a directory client
	 *
	 * @param options client options
	 */
	constructor({
		serviceUrl = 'https://plc.directory',
		headers,
		fetch: fetchFn = fetch,
	}: PlcClientOptions = {}) {
		this.serviceUrl = serviceUrl;
		this.#headers = headers;
		this.#fetch = fetchFn;
	}

	async #request(
		path: string,
		{ headers: protocolHeaders, ...init }: RequestInit & { headers: Record<string, string> },
		options: PlcRequestOptions | undefined,
	): Promise<Response> {
		const headers = new Headers(this.#headers);
		for (const source of [options?.headers, protocolHeaders]) {
			for (const [name, value] of new Headers(source)) {
				headers.set(name, value);
			}
		}

		const response = await (0, this.#fetch)(new URL(path, this.serviceUrl), {
			...init,
			headers,
			signal: options?.signal,
		});

		if (!response.ok) {
			throw await createClientError(response);
		}

		return response;
	}

	async #get<T>(
		path: string,
		{ accept, read }: ResponseFormat<T>,
		options: PlcRequestOptions | undefined,
	): Promise<T> {
		const response = await this.#request(path, { headers: { accept } }, options);

		try {
			const { json } = await read(response);
			return json;
		} catch (cause) {
			// leave out errors that aren't about the response itself, like the signal being aborted
			if (cause instanceof FetchResponseError || cause instanceof v.ValiError) {
				throw new InvalidResponseError(cause.message, { cause });
			}

			throw cause;
		}
	}

	/**
	 * fetches the DID document of an identity
	 *
	 * @param did identity to look up
	 * @param options request options
	 * @returns DID document
	 * @throws {PlcClientError} if the directory returns an error
	 * @throws {InvalidResponseError} if the response is malformed
	 */
	async getDocument(did: t.DidPlcString, options?: PlcRequestOptions): Promise<DidDocument> {
		const document = await this.#get(`/${encodeURIComponent(did)}`, documentFormat, options);
		assertDid(did, document.id);

		return document;
	}

	/**
	 * fetches the current state of an identity
	 *
	 * @param did identity to look up
	 * @param options request options
	 * @returns identity state
	 * @throws {PlcClientError} if the directory returns an error
	 * @throws {InvalidResponseError} if the response is malformed
	 */
	async getDocumentData(did: t.DidPlcString, options?: PlcRequestOptions): Promise<t.DocumentData> {
		const data = await this.#get(`/${encodeURIComponent(did)}/data`, documentDataFormat, options);
		assertDid(did, data.did);

		return data;
	}

	/**
	 * fetches the operations in effect for an identity
	 *
	 * @param did identity to look up
	 * @param options request options
	 * @returns operations, oldest first
	 * @throws {PlcClientError} if the directory returns an error
	 * @throws {InvalidResponseError} if the response is malformed
	 */
	async getOperationLog(
		did: t.DidPlcString,
		options?: PlcRequestOptions,
	): Promise<t.CompatibleOperationOrTombstone[]> {
		return await this.#get(`/${encodeURIComponent(did)}/log`, operationLogFormat, options);
	}

	/**
	 * fetches every operation of an identity, including nullified ones
	 *
	 * @param did identity to look up
	 * @param options request options
	 * @returns audit log entries, oldest first
	 * @throws {PlcClientError} if the directory returns an error
	 * @throws {InvalidResponseError} if the response is malformed
	 */
	async getAuditLog(did: t.DidPlcString, options?: PlcRequestOptions): Promise<t.AuditEntry[]> {
		return await this.#get(`/${encodeURIComponent(did)}/log/audit`, auditLogFormat, options);
	}

	/**
	 * fetches the latest operation of an identity
	 *
	 * @param did identity to look up
	 * @param options request options
	 * @returns latest operation
	 * @throws {PlcClientError} if the directory returns an error
	 * @throws {InvalidResponseError} if the response is malformed
	 */
	async getLastOperation(
		did: t.DidPlcString,
		options?: PlcRequestOptions,
	): Promise<t.CompatibleOperationOrTombstone> {
		return await this.#get(`/${encodeURIComponent(did)}/log/last`, lastOperationFormat, options);
	}

	/**
	 * submits a signed operation
	 *
	 * @param did identity the operation belongs to
	 * @param operation operation to submit
	 * @param options submit options
	 * @throws {PlcConflictError} if the identity has changed since
	 * @throws {PlcClientError} if the directory returns an error
	 */
	async submitOperation(
		did: t.DidPlcString,
		operation: t.OperationOrTombstone,
		options?: SubmitOperationOptions,
	): Promise<void> {
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (operation.prev !== null) {
			const ifMatch = options?.ifMatch ?? operation.prev;
			headers['if-match'] = ifMatch === '*' ? ifMatch : `"${ifMatch}"`;
		}

		const response = await this.#request(
			`/${encodeURIComponent(did)}`,
			{ method: 'POST', headers, body: JSON.stringify(operation) },
			options,
		);

		await response.body?.cancel();
	}

	/**
	 * fetches a page of operations from every identity, in the order they were accepted
	 *
	 * @param options export options
	 * @returns export entries, empty if there's nothing after the given sequence number
	 * @throws {PlcClientError} if the directory returns an error
	 * @throws {InvalidResponseError} if the response is malformed
	 */
	async export({ after, count, ...options }: ExportOptions): Promise<t.SequencedEntry[]> {
		const params = new URLSearchParams({ after: `${after}` });
		if (count !== undefined) {
			params.set('count', `${count}`);
		}

		return await this.#get(`/export?${params}`, exportFormat, options);
	}

	/**
	 * fetches the status of the directory
	 *
	 * @param options request options
	 * @returns directory status
	 * @throws {PlcClientError} if the directory is unhealthy
	 * @throws {InvalidResponseError} if the response is malformed
	 */
	async health(options?: PlcRequestOptions): Promise<t.PlcHealth> {
		return await this.#get('/_health', healthFormat, options);
	}
}

const assertDid = (expected: t.DidPlcString, actual: string): void => {
	if (actual !== expected) {
		throw new InvalidResponseError(`expected ${expected}, got ${actual}`);
	}
};

interface ResponseFormat<T> {
	accept: string;
	read: (response: Response) => Promise<ParsedJsonResponse<T>>;
}

const createJsonFormat = <T>(schema: v.GenericSchema<unknown, T>, maxSize: number): ResponseFormat<T> => ({
	accept: 'application/json',
	read: pipe(parseResponseAsJson(/^application\/json$/, maxSize), validateJsonWith(schema)),
});

const documentFormat: ResponseFormat<DidDocument> = {
	accept: 'application/did+ld+json,application/did+json,application/json',
	read: pipe(
		parseResponseAsJson(/^application\/(?:did\+json|did\+ld\+json|json)$/, MAX_RESPONSE_SIZE),
		validateJsonWith(identityDefs.didDocument),
	),
};

const exportFormat: ResponseFormat<t.SequencedEntry[]> = {
	accept: 'application/jsonlines',
	read: pipe(
		parseResponseAsJsonLines(/^application\/jsonlines$/, MAX_EXPORT_RESPONSE_SIZE),
		validateJsonWith(v.array(defs.sequencedEntry)),
	),
};

const documentDataFormat = createJsonFormat(defs.documentData, MAX_RESPONSE_SIZE);
const operationLogFormat = createJsonFormat(defs.operationLog, MAX_LOG_RESPONSE_SIZE);
const auditLogFormat = createJsonFormat(defs.auditLog, MAX_LOG_RESPONSE_SIZE);
const lastOperationFormat = createJsonFormat(defs.compatibleOperationOrTombstone, MAX_RESPONSE_SIZE);
const healthFormat = createJsonFormat(defs.health, MAX_RESPONSE_SIZE);
