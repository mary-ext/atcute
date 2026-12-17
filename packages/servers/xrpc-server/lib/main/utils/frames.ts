import { encode } from '@atcute/cbor';
import { concat } from '@atcute/uint8array';

import type { BuiltinSubprotocol } from './subprotocol.ts';

interface MessageFrameHeader {
	op: 1;
	t?: string; // Type discriminator for union messages (relative to NSID)
}

interface ErrorFrameHeader {
	op: -1;
}

interface ErrorFrameBody {
	error: string;
	message?: string;
}

export interface FrameEncoder {
	message(message: unknown): string | Uint8Array;
	error(error: string, message?: string): string | Uint8Array;
}

const createV1FrameEncoder = (serialize: (value: unknown) => string | Uint8Array): FrameEncoder => {
	return {
		message(message) {
			return serialize({ $type: 'message', payload: message });
		},
		error(error, message) {
			return serialize({ $type: 'error', error: error, message: message });
		},
	};
};

const V1_CBOR_ENCODER = createV1FrameEncoder(encode);
const V1_JSON_ENCODER = createV1FrameEncoder(JSON.stringify);

/**
 * resolves the frame encoder for a negotiated subprotocol; picked once per connection.
 *
 * @param protocol resolved wire subprotocol
 * @param nsid subscription NSID, used by v0 to rewrite each message's `$type` into a relative header
 *   discriminator
 * @returns frame encoder for message and error frames
 */
export const getFrameEncoder = (protocol: BuiltinSubprotocol, nsid: string): FrameEncoder => {
	switch (protocol) {
		case 'xrpc.v0.cbor': {
			const nsidPrefix = nsid + '#';

			return {
				message(message) {
					return encodeV0MessageFrame(message, nsidPrefix);
				},
				error: encodeV0ErrorFrame,
			};
		}
		case 'xrpc.v1.cbor': {
			return V1_CBOR_ENCODER;
		}
		case 'xrpc.v1.json': {
			return V1_JSON_ENCODER;
		}
	}
};

const encodeV0MessageFrame = (message: unknown, nsidPrefix: string): Uint8Array => {
	const header: MessageFrameHeader = {
		op: 1,
		t: extractMessageType(message, nsidPrefix),
	};

	return concat([encode(header), encode(omitMessageType(message))]);
};

const encodeV0ErrorFrame = (error: string, message?: string): Uint8Array => {
	const header: ErrorFrameHeader = {
		op: -1,
	};

	const body: ErrorFrameBody = {
		error: error,
		message: message,
	};

	return concat([encode(header), encode(body)]);
};

const extractMessageType = (message: unknown, nsidPrefix: string): string | undefined => {
	if (typeof message !== 'object' || message === null) {
		return undefined;
	}

	const obj: { $type?: unknown } = message;
	const type = obj.$type;

	if (typeof type !== 'string') {
		return undefined;
	}

	// If type starts with the subscription NSID, make it relative
	// e.g., "com.atproto.sync.subscribeRepos#commit" → "#commit"
	if (type.startsWith(nsidPrefix)) {
		return type.slice(nsidPrefix.length - 1);
	}

	// Otherwise return the full type
	return type;
};

const omitMessageType = (message: unknown): unknown => {
	if (typeof message !== 'object' || message === null) {
		return message;
	}

	const obj: { $type?: unknown } = message;
	const { $type: _type, ...rest } = obj;

	return rest;
};
