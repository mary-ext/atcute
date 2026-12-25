import { toBase64Pad } from '@atcute/multibase';
import { encodeUtf8, timingSafeEquals, toSha256 } from '@atcute/uint8array';

/**
 * formats the header Tap expects for its admin password
 *
 * @param password admin password
 * @returns `Authorization` header
 */
export const formatAuthHeader = (password: string): string => {
	return `Basic ${toBase64Pad(encodeUtf8(`admin:${password}`))}`;
};

/**
 * checks an `Authorization` header without leaking anything about the password
 *
 * @param header header to check
 * @param password admin password
 * @returns whether it matches
 */
export const verifyAuthHeader = async (header: string | null, password: string): Promise<boolean> => {
	const [actual, expected] = await Promise.all([
		toSha256(encodeUtf8(header ?? '')),
		toSha256(encodeUtf8(formatAuthHeader(password))),
	]);

	return timingSafeEquals(actual, expected);
};
