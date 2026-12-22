import { fromBase64Url, toBase64Url } from '@atcute/multibase';
import { decodeUtf8From, encodeUtf8 } from '@atcute/uint8array';

const encodeSegment = (value: unknown): string => {
	return toBase64Url(encodeUtf8(JSON.stringify(value)));
};

// oxlint-disable-next-line typescript/no-explicit-any
const decodeSegment = (segment: string): any => {
	return JSON.parse(decodeUtf8From(fromBase64Url(segment)));
};

/**
 * decodes a JWT without verifying it.
 *
 * @param jwt compact JWT
 * @returns its header and payload
 */
// oxlint-disable-next-line typescript/no-explicit-any
export const decodeJwt = (jwt: string): { header: any; payload: any } => {
	const [header, payload] = jwt.split('.');

	return { header: decodeSegment(header!), payload: decodeSegment(payload!) };
};

/**
 * replaces parts of a JWT while keeping its signature.
 *
 * @param jwt compact JWT
 * @param edits fields to override
 * @returns JWT with a signature that no longer matches
 */
export const tamperJwt = (jwt: string, edits: { header?: object; payload?: object }): string => {
	const { header, payload } = decodeJwt(jwt);

	return [
		encodeSegment({ ...header, ...edits.header }),
		encodeSegment({ ...payload, ...edits.payload }),
		jwt.split('.')[2],
	].join('.');
};
