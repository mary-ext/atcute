// oxlint-disable typescript/no-explicit-any

import type {
	InferOutput,
	ObjectSchema,
	VariantSchema,
	XRPCBlobBodyParam,
	XRPCLexBodyParam,
	XRPCProcedureMetadata,
	XRPCQueryMetadata,
	XRPCSubprotocol,
	XRPCSubscriptionMetadata,
} from '@atcute/lexicons/validations';

import type { Literal, Promisable } from '../../types/misc.ts';
import type { JSONResponse } from '../response.ts';

/**
 * untyped variant of {@link QueryContext} / {@link ProcedureContext}.
 *
 * `input` is set only when the lexicon declares a `lex` input body and the request JSON parsed successfully.
 * for blob inputs (and for procedures that declare no input at all) it is `undefined`; handlers that expect a
 * blob should stream from `request.body` directly.
 */
export type UnknownOperationContext = {
	request: Request;
	signal: AbortSignal;
	params: Record<string, Literal | Literal[]>;
	input?: Record<string, unknown>;
};

// #region Query

export type QueryContext<TQuery extends XRPCQueryMetadata> = {
	request: Request;
	signal: AbortSignal;
} & (TQuery['params'] extends ObjectSchema
	? {
			params: InferOutput<TQuery['params']>;
		}
	: {
			// params
		});

export type QueryHandler<TQuery extends XRPCQueryMetadata> = (
	context: QueryContext<TQuery>,
) => Promisable<
	TQuery['output'] extends null
		? Response | void
		: TQuery['output'] extends XRPCLexBodyParam
			? Response | JSONResponse<InferOutput<TQuery['output']['schema']>>
			: Response
>;

export type QueryConfig<TQuery extends XRPCQueryMetadata = XRPCQueryMetadata> = {
	handler: QueryHandler<TQuery>;
};

// #region Procedure

export type ProcedureContext<TProcedure extends XRPCProcedureMetadata> = {
	signal: AbortSignal;
} & (TProcedure['input'] extends XRPCBlobBodyParam
	? {
			request: Request & { readonly body: ReadableStream<Uint8Array> };
		}
	: TProcedure['input'] extends XRPCLexBodyParam
		? {
				request: Request & { readonly body: null };
			}
		: {
				request: Request;
			}) &
	(TProcedure['params'] extends ObjectSchema
		? {
				params: InferOutput<TProcedure['params']>;
			}
		: {
				// params
			}) &
	(TProcedure['input'] extends XRPCLexBodyParam
		? {
				input: InferOutput<TProcedure['input']['schema']>;
			}
		: {
				// input
			});

export type ProcedureHandler<TProcedure extends XRPCProcedureMetadata> = (
	context: ProcedureContext<TProcedure>,
) => Promisable<
	TProcedure['output'] extends null
		? Response | void
		: TProcedure['output'] extends XRPCLexBodyParam
			? Response | JSONResponse<InferOutput<TProcedure['output']['schema']>>
			: Response
>;

export type ProcedureConfig<TProcedure extends XRPCProcedureMetadata = XRPCProcedureMetadata> = {
	handler: ProcedureHandler<TProcedure>;
};

// #region Subscription

export interface UnknownSubscriptionContext {
	request: Request;
	signal: AbortSignal;
	params: Record<string, Literal | Literal[]>;
	/** resolved wire subprotocol for this connection */
	readonly subprotocol: XRPCSubprotocol;
}

export type SubscriptionContext<TSubscription extends XRPCSubscriptionMetadata> = {
	request: Request;
	signal: AbortSignal;
	/** resolved wire subprotocol for this connection */
	readonly subprotocol: XRPCSubprotocol;
} & (TSubscription['params'] extends ObjectSchema
	? {
			params: InferOutput<TSubscription['params']>;
		}
	: {
			// params
		});

export type SubscriptionHandler<TSubscription extends XRPCSubscriptionMetadata> = (
	context: SubscriptionContext<TSubscription>,
) => AsyncIterable<
	TSubscription['message'] extends ObjectSchema | VariantSchema<any>
		? InferOutput<TSubscription['message']>
		: never
>;

export type SubscriptionConfig<TSubscription extends XRPCSubscriptionMetadata = XRPCSubscriptionMetadata> = {
	handler: SubscriptionHandler<TSubscription>;
	/**
	 * wire subprotocols this endpoint will negotiate via `Sec-WebSocket-Protocol`. must include the lexicon's
	 * default subprotocol (`xrpc.v0.cbor` when undeclared). defaults to all built-in encodings (`xrpc.v0.cbor`,
	 * `xrpc.v1.cbor`, `xrpc.v1.json`).
	 */
	subprotocols?: readonly XRPCSubprotocol[];
};
