import {
	type BaseSchema,
	type ObjectSchema,
	type OptionalSchema,
	ValidationError,
	type XRPCSubscriptionMetadata,
	parse,
} from '@atcute/lexicons/validations';
import { ConnectionError, type Frame, type ReconnectInfo, websocket } from '@atcute/util-ws';

import { ProtocolError, SubscriptionError } from './errors.ts';
import { type DecodedFrame, createFrameDecoder } from './frame-decoder.ts';
import type { InterruptionError, MessageOf, Namespaced, SubscribeOptions } from './types.ts';

type Cursor = number | string;
/** stands in for the actual schema, which the options can't be resolved against while it's generic */
type CursorSchema = XRPCSubscriptionMetadata<
	ObjectSchema<{ cursor: OptionalSchema<BaseSchema<Cursor>> }>,
	null
>;

type ResolvedOptions = SubscribeOptions<CursorSchema>;

/** `cursorOf` is only required if there's no default for the lexicon's cursor */
type UntypedOptions = Omit<ResolvedOptions, 'cursorOf'> & Partial<Pick<ResolvedOptions, 'cursorOf'>>;

type Received =
	| { type: 'message'; message: unknown; cursor: Cursor | undefined }
	/** advances the cursor without being yielded */
	| { type: 'skipped'; cursor: Cursor | undefined };

/**
 * subscribes to an XRPC subscription
 *
 * messages are considered processed once the next one is requested, which is where reconnections resume from.
 * iteration ends on a normal close if the lexicon has no cursor.
 *
 * @param schema subscription schema, or a namespace containing `mainSchema`
 * @param options subscription options
 * @returns validated messages
 * @throws {ConnectionError} if the connection is lost and can't be resumed
 * @throws {SubscriptionError} if the server sends an error frame
 * @throws {ProtocolError} if a frame is malformed, or the server's sequence was reset
 * @throws the abort reason
 */
export const subscribe = async function* <TSchema extends XRPCSubscriptionMetadata>(
	schema: TSchema | Namespaced<TSchema>,
	options: SubscribeOptions<TSchema>,
): AsyncGenerator<MessageOf<TSchema>, void, void> {
	const metadata: XRPCSubscriptionMetadata = 'mainSchema' in schema ? schema.mainSchema : schema;

	const {
		cursor: initialCursor,
		cursorOf = getSequence,
		onInterrupt,
		onInvalidMessage,
		onOpen,
		params,
		recover,
		service,
		signal,
		subprotocol = metadata.subprotocol,
		...socketOptions
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see `CursorSchema`
	} = options as unknown as UntypedOptions;

	const decodeFrame = createFrameDecoder({
		nsid: metadata.nsid,
		subprotocol: subprotocol ?? 'xrpc.v0.cbor',
	});

	const messageTypes = getMessageTypes(metadata);
	const hasCursor = metadata.params !== null && 'cursor' in metadata.params.shape;

	if (typeof service === 'string') {
		// throw early, errors while connecting are retried
		buildUrl(service, metadata, {});
	}

	signal?.throwIfAborted();

	/** cursor of the last processed message */
	let position = initialCursor;
	/** same as `position`, but unset for caller-provided cursors as they might not be comparable */
	let lastCursor: Cursor | undefined;

	/** whether the connection hasn't sent a cursor yet */
	let isResuming = true;

	/** @returns false if the cursor was already processed */
	const acceptCursor = (cursor: Cursor): boolean => {
		const wasResuming = isResuming;
		isResuming = false;

		if (wasResuming && lastCursor !== undefined && cursor < lastCursor) {
			// every message from here on would be dropped as a duplicate
			throw new ProtocolError(
				'sequence_reset',
				`server resumed from before the cursor; expected=${lastCursor}; actual=${cursor}`,
			);
		}

		// replay includes the requested cursor
		if (wasResuming && cursor === position) {
			return false;
		}

		return lastCursor === undefined || cursor > lastCursor;
	};

	const receive = (data: Frame): Received | undefined => {
		let frame: DecodedFrame;
		try {
			frame = decodeFrame(data);
		} catch (err) {
			throw new ProtocolError('invalid_frame', `failed to decode frame`, { cause: err });
		}

		switch (frame.type) {
			case 'error': {
				throw new SubscriptionError(frame.error, frame.message);
			}
			case 'unknown': {
				return;
			}
		}

		const { body } = frame;

		// don't advance the cursor past types that aren't known yet
		if (typeof body.$type === 'string' && messageTypes?.has(body.$type) === false) {
			return;
		}

		const result = validateMessage(metadata, body);

		let cursor: Cursor | undefined;
		if (hasCursor && (result.ok || cursorOf === getSequence)) {
			cursor = cursorOf(result.ok ? result.value : body);

			if (cursor !== undefined && !acceptCursor(cursor)) {
				return;
			}
		}

		if (!result.ok) {
			onInvalidMessage?.(result.error, body);
			return { type: 'skipped', cursor };
		}

		return { type: 'message', message: result.value, cursor };
	};

	const shouldReconnect = async (error: unknown, { attempt, received }: ReconnectInfo): Promise<boolean> => {
		if (!isInterruption(error)) {
			return false;
		}

		const recovery = (await recover?.(error, { attempt })) ?? canResume(error, { hasCursor, received });
		if (recovery === false) {
			return false;
		}

		if (recovery !== true) {
			position = recovery.cursor;
			lastCursor = undefined;
		}

		return true;
	};

	const frames = websocket(
		async () => {
			const [currentService, currentParams] = await Promise.all([
				typeof service === 'function' ? service() : service,
				typeof params === 'function' ? params() : params,
			]);

			return buildUrl(
				currentService,
				metadata,
				hasCursor ? { ...currentParams, cursor: position } : currentParams,
			);
		},
		{
			...socketOptions,
			protocols: subprotocol !== undefined ? [subprotocol] : undefined,
			signal,
			shouldReconnect,
			onOpen: () => {
				isResuming = true;
				onOpen?.();
			},
			onInterrupt: (error, { attempt, delay }) => {
				if (isInterruption(error)) {
					onInterrupt?.(error, { attempt, delay });
				}
			},
		},
	);

	try {
		let result = await frames.next();

		while (!result.done) {
			let received: Received | undefined;
			try {
				received = receive(result.value);
			} catch (err) {
				// let `shouldReconnect` decide
				result = await frames.throw(err);
				continue;
			}

			if (received?.type === 'message') {
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated against the schema
				yield received.message as MessageOf<TSchema>;
			}

			if (received?.cursor !== undefined) {
				position = received.cursor;
				lastCursor = received.cursor;
			}

			result = await frames.next();
		}
	} finally {
		await frames.return();
	}
};

const isInterruption = (error: unknown): error is InterruptionError => {
	return (
		error instanceof ConnectionError || error instanceof SubscriptionError || error instanceof ProtocolError
	);
};

/** whether reconnecting wouldn't lose or repeat messages */
const canResume = (
	error: InterruptionError,
	{ hasCursor, received }: { hasCursor: boolean; received: boolean },
): boolean => {
	switch (error.name) {
		case 'ConnectionError': {
			// normal closes end subscriptions without a cursor
			return hasCursor || (!received && error.code !== 1000);
		}
		case 'SubscriptionError': {
			// other errors would only repeat
			return hasCursor && error.error === 'ConsumerTooSlow';
		}
		case 'ProtocolError': {
			return false;
		}
	}
};

const getSequence = (message: unknown): number | undefined => {
	if (typeof message !== 'object' || message === null || !('seq' in message)) {
		return;
	}

	return typeof message.seq === 'number' ? message.seq : undefined;
};

/** @returns known `$type` values, or `undefined` if the message isn't a union */
const getMessageTypes = ({ message }: XRPCSubscriptionMetadata): Set<string> | undefined => {
	if (message?.type !== 'variant') {
		return;
	}

	const types = new Set<string>();

	for (const member of message.members) {
		const { $type } = (member.type === 'record' ? member.object : member).shape;
		const literal = $type.type === 'optional' ? $type.wrapped : $type;

		types.add(literal.expected);
	}

	return types;
};

const validateMessage = (
	{ message }: XRPCSubscriptionMetadata,
	body: unknown,
): { ok: true; value: unknown } | { ok: false; error: ValidationError } => {
	if (message === null) {
		return { ok: true, value: body };
	}

	try {
		return { ok: true, value: parse(message, body) };
	} catch (err) {
		if (err instanceof ValidationError) {
			return { ok: false, error: err };
		}

		throw err;
	}
};

const buildUrl = (
	service: string,
	{ nsid }: XRPCSubscriptionMetadata,
	params: Record<string, unknown> = {},
): string => {
	const url = new URL(`/xrpc/${nsid}`, service);

	switch (url.protocol) {
		case 'http:': {
			url.protocol = 'ws:';
			break;
		}
		case 'https:': {
			url.protocol = 'wss:';
			break;
		}
	}

	for (const key in params) {
		const value = params[key];

		for (const item of Array.isArray(value) ? value : [value]) {
			if (item !== undefined && item !== null) {
				url.searchParams.append(key, String(item));
			}
		}
	}

	return url.href;
};
