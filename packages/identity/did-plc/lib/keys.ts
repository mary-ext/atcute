import { type FoundPublicKey, parseDidKey } from '@atcute/crypto';

/**
 * returns the type of a key that can sign operations
 *
 * @param key did:key to check
 * @returns key type, or undefined if it's malformed or of a type that can't sign operations
 */
export const getSigningKeyType = (key: string): FoundPublicKey['type'] | undefined => {
	try {
		return parseDidKey(key).type;
	} catch {
		return undefined;
	}
};
