import type { Did } from '@atcute/lexicons/syntax';

const WEB_DID_RE =
	/^did:web:([a-zA-Z0-9%-]+(?:(?:\.[a-zA-Z0-9%-]+)*(?:\.[a-zA-Z]{2,}))?)?((?::[a-zA-Z0-9\-%.]+)+)?$/;

const ATPROTO_WEB_DID_RE =
	/^did:web:([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*(?:\.[a-zA-Z]{2,})|localhost(?:%3[aA]\d+)?)$/;

/**
 * checks if input is a did:web identifier, note that you should probably use `isAtprotoWebDid` for
 * atproto-related cases as atproto only supports a subset of the did:web specification (namely, no custom
 * paths)
 */
export const isWebDid = (input: unknown): input is Did<'web'> => {
	return typeof input === 'string' && input.length >= 9 && WEB_DID_RE.test(input);
};

/** checks if input is a did:web identifier that is supported by atproto */
export const isAtprotoWebDid = (input: unknown): input is Did<'web'> => {
	return typeof input === 'string' && input.length >= 12 && ATPROTO_WEB_DID_RE.test(input);
};

/** normalize a did:web identifier */
export const normalizeWebDid = (did: Did<'web'>): Did<'web'> => {
	// keep path segments verbatim; decoding them would split a percent-encoded colon into two segments
	const [host, ...paths] = did.slice(8).split(':');

	const normalizedHost = encodeURIComponent(decodeURIComponent(host!).toLowerCase());
	if (paths.length > 0) {
		return `did:web:${normalizedHost}:${paths.join(':')}`;
	}

	return `did:web:${normalizedHost}`;
};

// a colon before the port is the only part of the host that may be percent-encoded
const WEB_DID_HOST_RE = /^([a-zA-Z0-9._-]+)(?:%3[aA](\d+))?$/;

/**
 * converts did:web identifier into the DID document's URL
 *
 * @param did did:web identifier
 * @returns URL of the DID document, using `http:` if the host is `localhost`
 * @throws {TypeError} if the host or path is invalid
 */
export const webDidToDocumentUrl = (did: Did<'web'>): URL => {
	const [host, ...paths] = did.slice(8).split(':');

	const match = WEB_DID_HOST_RE.exec(host!);
	if (match === null) {
		throw new TypeError(`invalid did:web host; did=${did}`);
	}

	const [, hostname, port] = match;
	const protocol = hostname!.toLowerCase() === 'localhost' ? 'http:' : 'https:';
	const authority = port !== undefined ? `${hostname}:${port}` : hostname;

	// keep path segments verbatim; decoding them would let `%3F` or `%23` cut off the trailing `did.json`
	const pathname = paths.length > 0 ? `/${paths.join('/')}/did.json` : `/.well-known/did.json`;

	const url = new URL(`${protocol}//${authority}${pathname}`);
	if (url.pathname !== pathname) {
		throw new TypeError(`invalid did:web path; did=${did}`);
	}

	return url;
};
