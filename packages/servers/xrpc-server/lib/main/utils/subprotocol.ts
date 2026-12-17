import type { XRPCSubprotocol } from '@atcute/lexicons/validations';

const BUILTIN_SUBPROTOCOL_LIST = ['xrpc.v0.cbor', 'xrpc.v1.cbor', 'xrpc.v1.json'] as const;

/** built-in wire subprotocols the server can encode */
export type BuiltinSubprotocol = (typeof BUILTIN_SUBPROTOCOL_LIST)[number];

const BUILTIN_SUBPROTOCOLS: ReadonlySet<string> = new Set(BUILTIN_SUBPROTOCOL_LIST);

const isBuiltinSubprotocol = (value: string): value is BuiltinSubprotocol => {
	return BUILTIN_SUBPROTOCOLS.has(value);
};

export interface ResolvedSubprotocols {
	/** unnegotiated default subprotocol */
	default: BuiltinSubprotocol;
	/** subprotocols accepted during negotiation */
	supported: ReadonlySet<string>;
}

/**
 * validates and resolves a subscription's default and supported subprotocols at registration time.
 *
 * @param declared subprotocol declared on the lexicon schema, if any
 * @param configured optional allowlist of subprotocols to negotiate
 * @returns resolved default and supported set
 * @throws if any subprotocol is unsupported or if `configured` omits the default
 */
export const resolveSubprotocols = (
	declared: XRPCSubprotocol | undefined,
	configured: readonly XRPCSubprotocol[] | undefined,
): ResolvedSubprotocols => {
	const fallback = declared ?? 'xrpc.v0.cbor';
	if (!isBuiltinSubprotocol(fallback)) {
		throw new Error(`unsupported XRPC subscription subprotocol: ${fallback}`);
	}

	if (configured === undefined) {
		return {
			default: fallback,
			supported: BUILTIN_SUBPROTOCOLS,
		};
	}

	const supported = new Set<string>();
	for (const token of configured) {
		if (!isBuiltinSubprotocol(token)) {
			throw new Error(`unsupported XRPC subscription subprotocol: ${token}`);
		}
		supported.add(token);
	}

	if (!supported.has(fallback)) {
		throw new Error(`configured subprotocols must include the lexicon default (${fallback})`);
	}

	return {
		default: fallback,
		supported: supported,
	};
};

export interface NegotiatedSubprotocol {
	/** subprotocol to echo in `Sec-WebSocket-Protocol`, or `undefined` when nothing matched */
	echo: BuiltinSubprotocol | undefined;
	/** subprotocol to encode outgoing frames with */
	encode: BuiltinSubprotocol;
}

/**
 * negotiates the wire subprotocol from a client's `Sec-WebSocket-Protocol` offer, matching case-sensitively
 * in client preference order. a subprotocol is only echoed when offered and supported; otherwise the stream
 * falls back to its lexicon default without echoing a header.
 *
 * @param offered raw `Sec-WebSocket-Protocol` request header, or `null` when absent
 * @param resolved subscription's default and supported subprotocols
 * @returns the subprotocol to echo (if any) and the one to encode with
 */
export const negotiateSubprotocol = (
	offered: string | null,
	resolved: ResolvedSubprotocols,
): NegotiatedSubprotocol => {
	if (offered !== null) {
		for (const token of offered.split(',')) {
			const trimmed = token.trim();
			if (isBuiltinSubprotocol(trimmed) && resolved.supported.has(trimmed)) {
				return { echo: trimmed, encode: trimmed };
			}
		}
	}

	return { echo: undefined, encode: resolved.default };
};
