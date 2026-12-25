import { decode, decodeFirst } from '@atcute/cbor';
import type { XRPCSubprotocol } from '@atcute/lexicons/validations';
import type { Frame } from '@atcute/util-ws';

/** decoded XRPC subscription frame */
export type DecodedFrame =
	| { type: 'message'; body: Record<string, unknown> }
	| { type: 'error'; error: string; message: string | undefined }
	/** unrecognized frame type, to be ignored as per the event stream spec */
	| { type: 'unknown' };

/** XRPC subscription frame decoder */
export type FrameDecoder = (data: Frame) => DecodedFrame;

export interface FrameDecoderOptions {
	/** used to expand relative v0 discriminators */
	nsid: string;

	/** frame format */
	subprotocol: XRPCSubprotocol;
}

/**
 * creates an XRPC subscription frame decoder
 *
 * @param options subscription and frame format
 * @returns a decoder for the frame format
 * @throws {Error} when the subprotocol is unsupported
 */
export const createFrameDecoder = ({ nsid, subprotocol }: FrameDecoderOptions): FrameDecoder => {
	switch (subprotocol) {
		case 'xrpc.v0.cbor': {
			return (data) => decodeV0CborFrame(data, nsid);
		}
		case 'xrpc.v1.cbor': {
			return decodeV1CborFrame;
		}
		case 'xrpc.v1.json': {
			return decodeV1JsonFrame;
		}
		default: {
			throw new Error(`unsupported XRPC subscription subprotocol: ${subprotocol}`);
		}
	}
};

const decodeV0CborFrame = (data: Frame, nsid: string): DecodedFrame => {
	const [header, afterHeader] = decodeFirst(assertBinary(data));

	if (!isObject(header) || !Number.isInteger(header.op)) {
		throw new Error(`invalid v0 frame header`);
	}

	switch (header.op) {
		case 1: {
			const type = header.t;
			const body = decode(afterHeader);

			if (!isObject(body) || (type !== undefined && typeof type !== 'string')) {
				throw new Error(`invalid v0 message frame`);
			}

			if (type !== undefined) {
				body.$type = type[0] === '#' ? nsid + type : type;
			}

			return { type: 'message', body };
		}
		case -1: {
			return decodeError(decode(afterHeader), 'v0');
		}
		default: {
			// the body might not be decodable
			return { type: 'unknown' };
		}
	}
};

const decodeV1CborFrame: FrameDecoder = (data) => {
	return decodeV1Envelope(decode(assertBinary(data)));
};

const decodeV1JsonFrame: FrameDecoder = (data) => {
	if (typeof data !== 'string') {
		throw new TypeError(`expected a text websocket message`);
	}

	return decodeV1Envelope(JSON.parse(data));
};

const decodeV1Envelope = (value: unknown): DecodedFrame => {
	if (!isObject(value) || typeof value.$type !== 'string') {
		throw new Error(`invalid v1 frame`);
	}

	switch (value.$type) {
		case 'message': {
			if (!isObject(value.payload)) {
				throw new Error(`invalid v1 message frame`);
			}

			return { type: 'message', body: value.payload };
		}
		case 'error': {
			return decodeError(value, 'v1');
		}
		default: {
			return { type: 'unknown' };
		}
	}
};

const decodeError = (value: unknown, version: string): DecodedFrame => {
	if (
		!isObject(value) ||
		typeof value.error !== 'string' ||
		(value.message !== undefined && typeof value.message !== 'string')
	) {
		throw new Error(`invalid ${version} error frame`);
	}

	return { type: 'error', error: value.error, message: value.message };
};

const assertBinary = (data: Frame): Uint8Array => {
	if (typeof data === 'string') {
		throw new TypeError(`expected a binary websocket message`);
	}

	return data;
};

const isObject = (value: unknown): value is Record<string, unknown> => {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
};
